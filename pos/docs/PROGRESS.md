# Cassidy's POS — Progress Tracker

> Fable updates this file **every session**. The task list was generated from `BLUEPRINT.md` §17.
> Status marks: `[ ]` todo · `[~]` in progress · `[x]` done · `[!]` blocked (add Q-xx) · `[-]` deferred (add reason)
> Split tasks get sub-IDs on their own line (e.g. `M3-T04a`).

## Current state
- **Current milestone:** M4 (kitchen printing, KDS and production). M3 closed by self-review; M2 closed with owner-policy items still tracked.
- **Current task:** M4-T08 print manager: T08a authorized hub management API/persistence, then T08b POS manager UI and browser verification. T07 shipped 4f44353; payment integration remains gated M6. Then T09 KDS, T10 scheduling, T11 promised times, T12 alerts. T05 waits for Q-08. Approved skills installed 14f68b2 (format follow-up dc37cee).
- **Last session:** 2026-11-07 (session 5 continued): approved skills 14f68b2; T07 receipts 4f44353; T08a backend efe0c30. T08b UI verified against live hub and loopback fake printer; final commit pending.
- **Blocked on owner:** `OPEN_QUESTIONS.md` (Q-01…Q-31 open; questionnaire at `docs/discovery/OWNER_QUESTIONNAIRE.md`). The published menu stays `placeholder` until the TO CONFIRM items (Q-26…Q-30) and the tax rounding question (Q-01) are answered; Q-31 (a topping on both halves) is an H-MONEY-POLICY question for the owner.
- **Verified:** M4-T06 full ship gate passed (245e02a): `pnpm check`, format check, secret scan; 139 POS, 60 database, 68 API, 34 hardware, 27 printing tests; 18/18 boundaries. Ticket snapshots and native Winspool fakes verified; no physical printer tested. Docs-only follow-ups use ship with `--skip-check`.

## Milestone status
| Milestone | Status | Acceptance report |
|---|---|---|
| M0 | in progress (T01–T03 done; rest needs owner input/hardware) | — |
| M1 | **done** — signed off by owner 2026-11-07 | [M1-acceptance.md](milestones/M1-acceptance.md) |
| M2 | **done** by self-review; T18 owner policy pending | [M2-acceptance.md](milestones/M2-acceptance.md) |
| M3 | **done** by self-review; documented deferrals | [M3-acceptance.md](milestones/M3-acceptance.md) |
| M4 | in progress (T01–T04 and T06 done; T05 blocked Q-08; T07 next) | — |
| M5 | not started | — |
| M6 | not started | — |
| M7 | not started | — |
| M8 | not started | — |
| M9 | not started | — |
| M10 | not started | — |
| M11 | not started | — |
| M12 | not started | — |

## Tasks

### M0 — Discovery kit and reference capture
- [x] M0-T01 — Write `docs/discovery/OWNER_QUESTIONNAIRE.md` from `OPEN_QUESTIONS.md`, in plain language, grouped by topic
- [x] M0-T02 — `docs/discovery/CURRENT_WORKFLOWS.md` template: one section per workflow (counter pickup, phone delivery, returning customer, dine-in, future order, coupon, void, refund, driver run, shift close, end of day) with steps, taps, screenshots
- [x] M0-T03 — `docs/specifications/MENU_PRICING_SPEC.md` template + **menu spreadsheet template** (CSV: categories, items, sizes, prices, modifier groups, topping prices by size, specialty recipes, combos, coupons)
- [ ] M0-T04 — Menu CSV → fixture importer in `packages/database/seed` with validation report
- [ ] M0-T05 — `docs/discovery/HARDWARE_INVENTORY.md`: terminals (model/OS), printers (exact model, interface, emulation, IP), cash drawers, network diagram, readers, phone system
- [ ] M0-T06 — `docs/discovery/DATA_MIGRATION_PLAN.md`: what SP1 can export (customers, addresses, order history, gift balances), formats, sample files
- [ ] M0-T07 — Capture 30+ real ticket examples (photos of SP1 kitchen tickets and receipts) into `docs/discovery/tickets/`
- [ ] M0-T08 — `docs/discovery/POS_REQUIREMENTS.md`: consolidated requirements with IDs (`R-xxx`) mapped to tasks

### M1 — Repository, platform and foundations
- [x] M1-T01 — Init git (with `.gitignore` incl. `.agent-drafts/`, `.env*`), pnpm workspace, Turborepo, TS strict base config, Prettier, ESLint
- [x] M1-T02 — Write ADR-0001…0009 files from §6.2; ADR template
- [x] M1-T03 — Create package/app skeletons from §7 with README stubs and one passing test each
- [x] M1-T04 — Dev Postgres via `infra/local/docker-compose.yml` (+ Windows-native install notes); Kysely + migration runner; first migration (locations, devices, audit_logs, idempotency_keys, outbox_events)
- [x] M1-T05 — Enforce dependency boundaries (§7.1) via eslint rules (e.g., `eslint-plugin-boundaries`)
- [x] M1-T06 — `packages/domain` money utils: `Cents` branded type, add/sub/multiply-by-qty, percent with half-up rounding, allocate (split) with remainder rules, format
- [x] M1-T07 — Clock and ID injection (`Clock`, `IdGen` UUIDv7) + test fakes in `packages/testing`
- [x] M1-T08 — Fastify app skeleton: config loading (zod-validated env), pino logging with PII redaction, `/v1/health`, error format (§11.1), request IDs
- [x] M1-T09 — Idempotency middleware backed by `idempotency_keys`
- [x] M1-T10 — Outbox + worker skeleton (durable job table, retry with backoff, dead-letter)
- [x] M1-T11 — WebSocket hub with typed topics + seq numbers; client lib with resync
- [x] M1-T12 — CI (GitHub Actions or local script): lint, typecheck, unit, integration with Postgres service
- [x] M1-T13 — Secret handling: `.env.example`, secret scanning pre-commit hook, `.gitignore`
- [x] M1-T14 — Backup/restore proof of concept (pg_dump schedule + restore script)
- [x] M1-T15 — `docs/runbooks/dev-setup.md`

### M2 — Menu, pricing engine and menu admin
- [x] M2-T01 — Menu schema in `contracts` + migrations (group B) + `PublishedMenu` model with versioning
- [x] M2-T02 — Placeholder Cassidy's-like menu fixture (pizzas S/M/L/XL, 20 toppings, 6 specialties, wings, sides, drinks, 3 combos, 5 coupons) labeled `placeholder`
- [x] M2-T03 — Engine core: validation pipeline, base variant pricing, quantity, structured errors, explanation lines
- [x] M2-T04 — Portions WHOLE/LEFT/RIGHT (+ optional quarters/thirds via config) with portion factor policy (Q-02)
- [x] M2-T05 — Actions ADD/REMOVE/LIGHT/EXTRA/DOUBLE/ON_SIDE with configurable pricing; topping counting strategy (Q-04)
- [x] M2-T06 — Specialty recipes: included toppings, removal (no credit default), substitution credit tiers
- [x] M2-T07 — Half-and-half with policy HIGHER_HALF/AVERAGE/SUM_OF_HALVES (Q-03)
- [x] M2-T08 — Combos with slots, eligibility, upgrades; qualification suggestions
- [x] M2-T09 — Discounts/coupons engine with eligibility, exclusions, stacking policy (Q-05), BOGO, thresholds
- [x] M2-T10 — Price books + time/channel rules; store hours & availability (86)
- [x] M2-T11 — Fees (delivery fee placeholder) and tax categories, per-category rounding, delivery-fee taxability flag (Q-06)
- [x] M2-T12 — Golden-fixture runner + fixture authoring helper + report (counts by status)
- [x] M2-T13 — Grow to **≥200 fixtures** covering every rule and interaction
- [x] M2-T14 — Property-based tests (fast-check): totals = sum of parts, non-negative, determinism, order-independence of modifier input
- [x] M2-T15 — `GET /v1/menu` and `POST /v1/orders/quote` endpoints
- [x] M2-T16 — Admin menu editor (apps/admin): categories, items, sizes, modifier groups, topping price grid by size, specialties, combos, coupons, 86 toggles, publish with diff preview
- [x] M2-T17 — Real menu + owner-verified fixtures: `cassidysMenu()` from the owner document; 134 fixtures verified against it (≥50). Open: TO CONFIRM items Q-26…Q-30 keep the menu `placeholder` until priced; accountant to confirm tax rounding (Q-01)
- [!] M2-T18 — `docs/specifications/MENU_PRICING_SPEC.md` finalized (policies + chosen Q answers) — partial: engine decisions from M2 recorded (§5, §6, §7); `Chosen` column and PLACEHOLDER banner wait for the owner

### M3 — First complete order-taking vertical slice
- [x] M3-T01 — Order schema (group D) + event store + projections; optimistic concurrency
- [x] M3-T02 — Staff: employees/roles/permissions tables, PIN auth, device registration, session expiry
- [x] M3-T03 — Order lifecycle service enforcing §8.3 transitions
- [x] M3-T04 — Display-number allocation per location/business day; business-date calc (Q-14, Q-15)
- [x] M3-T05 — `packages/ui` touch kit: buttons, grids, PIN pad, numpad, toasts, status header, modal sheet
- [x] M3-T06 — POS shell: login, order type, header status lights (hub/net/print/reader), navigation
- [x] M3-T07 — Main order entry 3-panel screen with category/item grids and live ticket from `/quote`
- [x] M3-T08 — Pizza builder (size/crust/sauce/cheese/topping matrix with portions/actions/half-and-half specialty)
- [-] M3-T09 — Combo builder + "qualifies for combo" prompt — deferred: the owner's menu has no combos (Q-32); the engine supports them (M2-T08)
- [x] M3-T10 — Order review: line tap (quantity, edit pizza, remove), order note (FulfillmentSet), void after sending with manager approval; promised time moved to M4-T11 where the real rule lives
- [x] M3-T11 — Submit/accept, edit after submit from the board (each change a revision; Done returns to the board), cancel with reason, manager override sheet (checked live as cashier with the owner's PIN)
- [x] M3-T12 — Real-time sync: ticketed WS auth, per-location topics, latency test; POS subscribes to `orders.<locationId>` and refetches the order on screen when another terminal moves it (order list lands with T14)
- [x] M3-T13 — Terminal outbox (IndexedDB) for hub-unreachable submits + "not sent" banner + replay (checked live: hub killed mid-order → restart → order arrived once)
- [x] M3-T14 — Open orders board (filters: type, status, time); realtime refresh + 30 s fallback poll; lifecycle steps from the board (checked live with two terminals)
- [x] M3-T15 — Shortcut audit: digits 1–99, focused Enter, quantity handoff and modal isolation; 139 POS tests and live 1024×768 check. Ctrl+P remains M6.
- [x] M3-T16 — Demo script `docs/milestones/M3-demo.md`

### M4 — Kitchen printing, KDS and production
- [x] M4-T01 — Production schema (group H): stations, routing rules (item/category → station), printers, print_jobs
- [x] M4-T02 — Ticket document model + layout rules from `escpos-printer` skill (halves, removals inverted, MODIFIED tickets, no prices on kitchen) — 21e5e60, 20 tests/15 snapshots
- [x] M4-T03 — Encoders: `escpos`, `star-line/starprnt`, `star-graphic` raster (bitmap render) — b6877f4
- [x] M4-T04 — Print spooler service (`services/hardware`): durable queue, TCP 9100 sender, Windows spooler RAW fallback, status polling, retry/backoff, idempotent job IDs — software verified; model compatibility T05
- [x] M4-T04a — Durable job store, per-printer claims, conservative crash recovery, TCP sender and fake-printer integration — 26d07f6
- [x] M4-T04b — Windows RAW transport, status polling and worker entry point — e90b565
- [!] M4-T05 — Real-printer bring-up for each Cassidy's printer model — Q-08 inventory required (H-PROD not required for test bench)
- [x] M4-T06 — Routing: order fire → production tickets per station; reroute to backup printer — 245e02a
- [x] M4-T07 — Customer receipt template (4f44353): 14 tests/3 snapshots; full gate passed. Payment ledger/tender amounts and dispatch remain M6/H-PAY; current layout displays hub payment status and optional blank tip line.
- [ ] M4-T08 — Print manager UI: printers, status, test print, failed jobs, retry/reroute, reprint with reason (audit)
  - [x] M4-T08a — Manager permission, scoped read/action API, durable test print/retry/reprint and audit/idempotency tests (efe0c30)
  - [~] M4-T08b — POS print manager verified; final ship gate pending
- [ ] M4-T09 — KDS app: station queues, aging colors, bump/recall, MODIFIED flags, all-day counts, bump-bar keys
- [ ] M4-T10 — Scheduled orders: fire at `scheduled_at − lead time`; future-order board
- [ ] M4-T11 — Promised-time v1: base prep time by type + load factor from open tickets (configurable)
- [ ] M4-T12 — Printer/paper alerts on POS header and Print manager

### M5 — Customer CRM, delivery and dispatch
- [ ] M5-T01 — Customers schema (group C, minus auth/payment): phones, multiple addresses, notes, flags (e.g., "no delivery", "VIP")
- [ ] M5-T02 — Phone-first lookup UI with instant search; create/edit customer inline
- [ ] M5-T03 — Address validation/geocoding adapter (provider TBD, cached locally; works offline with last-known coords)
- [ ] M5-T04 — Order history + "repeat last order" (re-priced on current menu, with diff shown)
- [ ] M5-T05 — Delivery zones (polygon or radius), fees, minimums, out-of-zone handling, delivery quote
- [ ] M5-T06 — Caller-ID integration (Twilio webhook relay and/or USB box adapter) → screen pop
- [ ] M5-T07 — Driver shifts: clock-in as driver, bank amount, availability roster
- [ ] M5-T08 — Dispatch board: ready orders, drivers, group 2–3 stops, depart/return, late warnings, map/zone view
- [ ] M5-T09 — Driver web app (minimal P1): my run, stops, navigate link, mark delivered, cash collected
- [ ] M5-T10 — Driver settlement: cash collected vs owed, tips, per-delivery/mileage reimbursement (Q-18), shortages
- [ ] M5-T11 — SP1 customer import (from M0-T06 export) with dedupe and dry-run report (H-DATA)
- [ ] M5-T12 — Delivery simulation tests (full shift with 3 drivers)

### M6 — Payments, cash handling and financial integrity
- [ ] M6-T01 — `docs/specifications/PAYMENTS_SPEC.md` + `ACCOUNTING_LEDGER_SPEC.md` (states, flows, ledger accounts, reconciliation)
- [ ] M6-T02 — `PaymentProvider` interface: createCheckout, getStatus, capture, cancel, refund, reconcile, (savePaymentMethod later) + `FakeProvider`
- [ ] M6-T03 — `StripeTerminalProvider` (server-driven): PaymentIntent `card_present`, `readers.processPaymentIntent`, cancelAction, status polling, idempotency keys, metadata.orderId
- [ ] M6-T04 — Webhook path: cloud relay or polling fallback → hub inbox with dedupe
- [ ] M6-T05 — Payment UI: reader status, waiting state, cancel, approved/declined, retry
- [ ] M6-T06 — Cash tender: quick bills, change due, drawer kick, rounding none
- [ ] M6-T07 — Split tender/split check (by item, even, amount) using allocation utils
- [ ] M6-T08 — Tips: on-reader tipping config; delivery/after-the-fact tips via manual capture or adjustment per ADR; tips by employee
- [ ] M6-T09 — Refunds (full/partial) and voids with manager PIN; refund after production
- [ ] M6-T10 — Manager console: overrides, exception queue (conflicting payments, unresolved attempts), audit search
- [ ] M6-T11 — Drawers & shifts: open with float, cash drops, paid-outs, blind count by denomination, variance
- [ ] M6-T12 — Daily close (Z): sales, discounts, voids, refunds, tax, tips by staff, tenders, order counts, average ticket; locks business day
- [ ] M6-T13 — Stripe payout reconciliation report (charges − refunds − fees vs payout)
- [ ] M6-T14 — Gift card ledger (internal stored value) — **only if Q-24 says needed now**, else defer
- [ ] M6-T15 — PCI scope note + security controls checklist

### M7 — AI phone ordering integration
- [ ] M7-T01 — Machine-readable menu schema endpoint (names, aliases, sizes, modifiers, portions, constraints, availability)
- [ ] M7-T02 — Alias/synonym table ("pep", "pepperoni", "roni") managed in admin
- [ ] M7-T03 — `/ai-orders/quote`, create, revise, cancel with API-key scope and idempotency on `external_order_id`
- [ ] M7-T04 — Structured clarification errors with suggestions
- [ ] M7-T05 — `NEEDS_REVIEW` status + AI review queue UI
- [ ] M7-T06 — Customer matching by caller phone (only attach on match rules)
- [ ] M7-T07 — Pay-by-link: Stripe-hosted payment link via SMS for phone orders (optional, H-PAY)
- [ ] M7-T08 — Store-offline/closed responses (hub heartbeat, hours)
- [ ] M7-T09 — Agent adapter in the phone-agent repo (tool definitions calling these APIs) — coordinated with that codebase
- [ ] M7-T10 — Test-call harness: ≥100 scripted scenarios (common, complex halves, coupons, changes mid-call, ambiguous, out-of-zone)
- [ ] M7-T11 — Transcript storage with PII redaction + discrepancy dashboard
- [ ] M7-T12 — Retire SP1 XML path (after M11 cutover)

### M8 — Online ordering and customer accounts
- [ ] M8-T01 — Cloud API + DB baseline (infra/cloud), menu publish from hub → cloud
- [ ] M8-T02 — Hub ↔ cloud sync service (outbox up, online orders down), heartbeat, auto-pause online ordering on hub silence
- [ ] M8-T03 — Storefront (mobile-first): menu, pizza builder (shared components), cart, quote via engine
- [ ] M8-T04 — Guest checkout + customer accounts (managed identity), saved addresses, order history, reorder
- [ ] M8-T05 — Stripe-hosted checkout / Payment Element (per stripe-best-practices), webhooks, saved payment methods via Stripe
- [ ] M8-T06 — Pickup/delivery selection, zone check, scheduled orders, store hours
- [ ] M8-T07 — Order status page + SMS/email confirmations (opt-in rules)
- [ ] M8-T08 — Online menu availability sync (86 at store → hidden online)

### M9 — Inventory, recipe costing, labor and reporting
- [ ] M9-T01 — Inventory schema (group I), units and conversions (lb, oz, case, each)
- [ ] M9-T02 — Recipes per item/size/modifier portion (half topping = half quantity)
- [ ] M9-T03 — Sales → theoretical usage movements (transactional with order completion)
- [ ] M9-T04 — Physical counts, receipts, vendor prices, waste entries
- [ ] M9-T05 — Variance (ideal vs actual) and food-cost % reports
- [ ] M9-T06 — ProfitPlus connector (format per Q-13: file export/import or API)
- [ ] M9-T07 — Product mix, discount, hourly sales, channel reports; CSV export
- [ ] M9-T08 — Time clock: clock in/out, breaks, edits with manager approval, overtime flags (CA rules per Q-25)
- [ ] M9-T09 — Labor % report and basic schedule view
- [ ] M9-T10 — Accounting export (QuickBooks or CSV journal per Q-21)

### M10 — Reliability, security and production hardening
- [ ] M10-T01 — `THREAT_MODEL.md` + fixes
- [ ] M10-T02 — Security review: auth, permissions, API keys, dependency audit, secret scan, pen-test of role escalation
- [ ] M10-T03 — Hub installer (service, Postgres, migrations, certs), upgrade + rollback scripts
- [ ] M10-T04 — Backups: 5-min local WAL/incremental + nightly encrypted cloud copy; restore drill
- [ ] M10-T05 — Fault-injection suite: internet loss, hub restart mid-submit, printer pull, Stripe timeout, duplicate webhooks, clock/DST
- [ ] M10-T06 — Load test at ≥5× peak with 12 terminals + Friday-rush simulation
- [ ] M10-T07 — Monitoring & alerting (hub health, queue depth, print failures, sync lag, disk, backups) → owner phone
- [ ] M10-T08 — Privacy: retention policy, customer data export/delete workflow
- [ ] M10-T09 — Runbooks: hub failure, printer failure, internet outage, payment exceptions, end-of-day issues, restore
- [ ] M10-T10 — `GO_LIVE_CHECKLIST.md` incl. Stripe go-live checklist, live key switch procedure (H-PAY)

### M11 — Shadow operation and controlled pilot
- [ ] M11-T01 — Install on shop hub + terminals alongside SP1 (SP1 remains system of record)
- [ ] M11-T02 — Replay sanitized historical orders; compare totals/tax with SP1
- [ ] M11-T03 — Speed benchmark: same orders on SP1 vs new POS (median seconds, taps)
- [ ] M11-T04 — Shadow shifts (double entry on slow shifts), defect triage
- [ ] M11-T05 — Training materials: quick cards, short videos, manager guide
- [ ] M11-T06 — Limited pilot (e.g., weekday lunch, pickup only) with live payments (H-PAY)
- [ ] M11-T07 — Cutover plan + rollback plan; SP1 data freeze/import
- [ ] M11-T08 — Full cutover; daily reconciliation reports for 4 weeks

### M12 — Multi-location and commercial readiness
- [ ] M12-T01 — Location provisioning (hub image, Stripe location/readers, config)
- [ ] M12-T02 — Central menu templates + per-location price overrides
- [ ] M12-T03 — Cross-location reporting and permissions
- [ ] M12-T04 — Tenant/location isolation tests (data and payments)
- [ ] M12-T05 — Remote update orchestration with staged rollout and rollback
- [ ] M12-T06 — Commercial readiness assessment (licensing, support, onboarding)

## Session log
<!-- Newest first. Format: see BLUEPRINT §16.2 -->

### 2026-11-07 · Session 5 (continued) · M4 printing · Codex as lead
- T08a shipped efe0c30 (11 new HTTP/Postgres tests; API 79). Additive PRINT_MANAGE migration applied locally. T08b live check at 1024x768: no-printer empty state; owner F10 opens; cashier entry hidden/F10 inactive; 56px buttons; real hub queued test to loopback fake TCP printer (342 bytes), FAILED after two simulated pre-write errors, same job retry SENT on attempt 3, UNKNOWN simulation offers only reasoned reprint, copy has separate job ID and reaches SENT. Screenshot `logs/m4-print-manager.png`. Seven UI tests cover states, required reason, lost-response key recovery across reload, auth expiry and rejected actions. Source uncertain job remains unchanged; real paper/status still Q-08/T12. Fake fixture is explicitly DEV/loopback and is disabled after verification; audits/jobs retained, no real hardware touched.
- Gate observation: two pre-existing POS fake-timer idle-lock tests failed during one full parallel run, then all 139 existing POS tests passed focused and the next full check passed without changing their assertions. Record for M10 test-stability investigation if it recurs. Skill YAML formatting corrected in dc37cee; no assertions weakened.
- T07 shipped 4f44353: full check passed, formatting and secret gate passed. T08 split into backend and UI. Plan: explicit PRINT_MANAGE permission for owner/manager, location-scoped printer/job listing; durable, reasoned test/retry/reprint and existing backup reroute. UNKNOWN jobs never get a blind retry; SENT/UNKNOWN can create an explicit labeled reprint. Physical health remains honestly unobserved until T12 persistence; queue outcomes must not imply paper confirmation. Test through PostgreSQL + HTTP before connecting the UI.
- Approved skills/document corrections shipped 14f68b2. T07 checkpoint: 14 receipt tests added after observing missing-formatter failures; printing package now 41 passing tests. Three receipt snapshots cover 42/48 columns, cancellation and reprint; all encoders accept the documents. Raster inspected at `logs/m4-receipt-raster.png`. Uses submitted hub snapshots with exact safe integer formatting, no repricing/balance inference or tender integration. Self-review changed the detail heading to include fees/tax accurately. No POS screen or hub route changed, so no live browser interaction applies to this pure formatter. Next: full ship gate, then T08 backend and manager UI.
- Owner approved the staged skill patch and build resumption. Applied three project-local adaptations with canonical Codex bodies and thin Fable entry points; corrected uncertain-print delivery and placeholder tax wording. Removed upstream review bundles (GSD, Karpathy, Diagram, full Impeccable and Matt packs); retained the report, provenance/hash manifest and approved adaptation sources. Three frontmatter validations passed. No candidate executable was run. M4-T07 plan: pure receipt formatter using hub snapshot amounts, 42/48-column snapshots, discounts/fees/taxes/complimentary items, promised time and reprint labeling. Payment processing and payment-ledger integration stay behind H-PAY at M6.
- Skill review complete: pinned upstream downloads and SHA-256 manifest staged outside the project at `C:/Dev/skill-review-20261107`. Recommend three narrow local adaptations (cassidys-grill, cassidys-to-tickets, cassidys-ui-review), preserving the existing project authorities. First two explicit-only. Defer full GSD, Karpathy guidance, Diagram Design and redundant TDD/debug workflows. Proposed 20-file patch includes attribution, shared Codex/Fable discovery, and wording corrections for uncertain printer delivery and the existing placeholder tax rounding; no pricing or implementation change. All three proposed skill frontmatters validate; `git apply --check` passes without applying. Static review only, no installed-skill behavior test. No candidate engines/hooks/scripts run, no active skill files changed. Owner explicitly requested approval before execution; next action is approval of the staged patch, not resumption of M4.
- Build stopped as requested after T06 245e02a. Full gate green: database 60, API 68, hardware 34, printing 27, POS 139, boundaries 18/18. Next T07 receipts, then T08–T12. No dev servers running, no new migration after T01, no physical printers contacted; DebugReview untouched. New owner instruction: research Matt Pocock grill-me/to-tickets, Karpathy-style guidance, GSD and Impeccable/diagram; stage downloads outside active skill paths, compare against committed project rules, present exact recommendation/conflicts, and wait for approval before installing or changing instructions.
- T06 checkpoint: atomic routing implemented; database/API scoped checks pass. Tests exercise multi-station/deduplicated rules, changed-only tickets, cancellations, backup selection, missing-route rollback, competing fire requests, audited reroute with narrower paper, and refusal to move uncertain jobs. Added removed-line/note-only and mid-transaction missing-printer rollback checks for final gate. HTTP test confirms actionable 409 and replay of a successful fire produces one ticket. Self-review: no client pricing, socket I/O, real config seeding or direct order mutation; full kitchen snapshots retain diff history. Database now depends on the pure printing package to persist documents atomically. No UI changed; HTTP + PostgreSQL verification applies. Owner redirected: finish T06, record stopping point, research/stage skills and wait for installation approval.
- T04b shipped e90b565 through full gate. T06 plan: production persistence as a transaction participant in OrderStore; pure station routing/diff helpers; multi-station integration tests for fire, edits, cancel, duplicate revision, rollback and disabled/backup configuration. Full kitchen snapshots retained for reliable future diffs; only changed work prints on revisions. No physical devices or real routing defaults seeded. No configured stations preserves pre-M4 dev behavior; partially configured routing must reject missing destinations rather than lose lines. Manual uncertain-job reconciliation belongs to T08.
- T04b checkpoint: 34 hardware tests pass, including eight native API-fake scenarios under one native harness test. TCP status fake covers sequential queries, paper-out/low, cover, offline, invalid replies and timeout; preflight holds/recovery, loop error/shutdown covered. Windows helper compiles locally without printer access. Local PowerShell policy disallowed scripts, so fixed C# executable is compiled with installed .NET Framework instead; no policy change. Self-review: no shell interpolation, payload logging, speculative Star queries or replay of uncertain writes. Health-to-UI remains T08/T12. Added existing tsx version for runnable worker. Full gate next.
- T04a shipped 26d07f6 through full gate. T04b plan: fixed Windows RAW helper (structured stdin, no shell interpolation), injected helper failure tests and native compile check; opt-in ESC/POS realtime status with fake TCP tests, Windows queue status, runnable worker with shutdown/error tests. Unknown Star status remains explicit pending Q-08; no blind status commands to unconfirmed models. No physical printer will be contacted.
- T04a checkpoint: isolated job-store tests cover concurrent enqueue/content conflict, per-printer exclusivity, retry ordering/due time, stale claims and disabled/location isolation. Local TCP fake proves refusal → backoff → one byte-exact delivery → restart without resend. Ambiguous write test stays UNKNOWN; invalid document sends nothing; failure alerts/limit tested. Database 49 tests, hardware 5 tests. No new schema or real device changes. Full ship gate next.
- T03 shipped b6877f4, full gate passed. T04 split: (a) database job store + worker/TCP sender + FakePrinter; (b) Windows RAW/status/entry point. Plan tests first for idempotent enqueue, competing workers, backoff/restart, disabled hardware and uncertain write recovery. No automatic resend after possibly delivered bytes; UNKNOWN is an actionable outcome, not proof of failure. No cash drawer or payment work.
- T03 checkpoint: 7 initial red encoder tests, then 27 total printing tests pass, 19 snapshots; scoped typecheck/lint/format green. Reviewed explicit vendor-byte expectations and 576×252 raster artifact (logs/m4-ticket-raster.png): portions, NO ONION and allergy note legible/inverted. No physical hardware claim. Full ship gate next.
- T02 shipped 21e5e60 through full check/format/secret scan. T03 plan: byte-tested ESC/POS and Star text profiles using official manuals, deterministic 576-dot bitmap renderer and Star Graphic framing; no hardware I/O. Real-model compatibility remains Q-08/M4-T05. Manuals and tested command subset will be recorded in printing README.
- T02 checkpoint: 18 initial red tests before implementation; now 20 printing tests and 15 reviewed text snapshots pass, plus typecheck/lint/format. Pure document model preserves scale-aware wrapping, existing hub labels, removals and critical notes, modified/reprint/cancel banners, complimentary changes; no money rendering or hardware I/O. Added workspace contracts dependency only. No UI changed; browser check applies when a preview/manager UI is added. Full ship gate next.
- Plan T02: packages/printing document/layout types and pure kitchen formatter, 15 text snapshots plus emphasis, width and control-byte checks. Preserve portions and hub kitchen names, emphasize removals/allergies, diff only changed lines, print configured complimentary items without pricing. Then T03 encoders/manual research, T04 fake-printer spooler; real hardware waits Q-08 and routing remains configurable Q-16. Read current handoff, contract, progress, prompt, printing/testing/local-first skills and M4 blueprint. Existing untracked DebugReview remains untouched.

### 2026-11-07 · Session 4 · M3 close → M4 · Codex as lead
- Final record: shipped M3-T15 138f768, M3-T16 b717530, M3 acceptance 3efa1b7 and M4-T01 9b824a0. Both code commits passed full check + format + secret scan; no push. Applied only additive migration 2026110701_production to local dev DB. Dev servers stopped. Next M4-T02 (15 ticket snapshots); hardware Q-08 and routing Q-16 remain open. No owner decision or pricing policy changed; DebugReview untouched.
- M4-T01 checkpoint: all 8 production-schema integration tests pass, database total 43; format/typecheck/lint pass. Initial seven schema tests were red before migration. Self-review added cross-location coverage and documented transport uncertainty. Broader tests exposed existing outbox fixtures mixing a fixed worker clock with database wall time; aligned fixture `availableAt` with injected clock and added an exact due-time test, preserving every existing assertion. New migration is additive; full ship gate next.
- M3 acceptance committed as 3efa1b7. M4-T01 plan: new additive migration 2026110701_production, matching Kysely types, isolated PostgreSQL tests and database README. Seven group-H tables, scoped foreign keys, revision-bound production snapshots, append-only production events, durable print jobs with dedupe and explicit reprint reasons. No hardware addresses seeded; Q-08/Q-16 remain configuration decisions. Transport delivery uncertainty must remain representable; schema alone cannot promise exactly-once paper output.
- M3 closed by self-review: T15 138f768, T16 b717530; acceptance report reconciles current automated/live evidence, prior session evidence and deferrals. No sign-off requested and no business policy changed. Next M4-T01: additive production schema plus tests; preserve unresolved hardware/routing configuration.
- Checkpoint: M3-T15 implemented test-first: initial 4 red tests, 1 builder regression, then 3 reviewer regressions reproduced and fixed. Final full check and scoped POS format/typecheck/lint passed (139 POS tests, 18/18 boundaries); 492/492 pricing fixtures (134 verified), 79/79 rules. No tests weakened. Shipped 138f768 through the full gate (check + format + secret scan).
- Live verification complete in the in-app Chromium browser at 1024×768 against one clean dev hub. #7: quantity 2 via Enter, $18.64; options quantity 3 and builder quantity 2, Ctrl+S isolation/Escape checked. #8: half Combination/half pepperoni Large, $34.29 + $3.34 = $37.63, one ranch. #9: offline added line + submit/fire (3 queued commands), browser reload, hub restart and sign-in replayed one visible order with two lines at $18.64. Owner Ready reached cashier board without refresh in 137 ms (one local observation, not p95). Cashier Ready was denied as expected. Saved screenshots in logs/m3-shortcuts.png and logs/m3-replay.png. Servers stopped after checks.
- Tooling resolved: use host-accessible Vite bound to 127.0.0.1 (`pnpm --filter @cassidys/app-pos dev --host 127.0.0.1`) with approved host execution when the sandbox server is unreachable. In-app browser works; no Firefox restore needed. Browser reload while hub is down requires signing in again after restart; queue persists.
- Delegation: read-only narrow review card `.agent-drafts/M3-shortcut-review.md`, reviewer found two concrete issues; lead fixes only, no helper edits or commits. No business decisions made.
- Plan (M3-T15): test digits for next-item quantity (1–99), Enter on a focused item, options/builder quantity handoff, and shortcut isolation while sheets/builders are open. Touch POS order entry, options, builder/shell handoff and their tests. Preserve event/idempotency and hub-only pricing paths. Then browser-check against one clean dev hub, self-review, ship, write M3 demo and acceptance, continue M4-T01.
- Orientation: read HANDOFF, CLAUDE, current PROGRESS and FABLE_PROMPT; surveyed repository paths, blueprint M3/M4 and interaction requirements, owner questions, delegation rules and testing/domain skills. Only pre-existing untracked file is docs/CassidysPOSDebugReview; leave for M10. Found stale M2/M3 summary rows; reconcile at acceptance. No owner policy changed.

### 2026-11-07 · Session 3 (checkpoint, in progress) · M2 · Fable 5.1 as lead
- Checkpoint 3 (where I left off): T13 cards 1–3 integrated (78798b6, 0ea076c, 63ee11a; 263 fixtures, 51/69 rules). Engine fixes from fixture findings: partial-portion REMOVE kept its portion, MONDAYMED sizeKeys, full day names, explanation shows price rule and half-and-half base note (2a9568d). Still out: T13 combos-coupons card, T14 property tests card, T16 admin editor card. After those: T17 (needs Q-01…Q-07), T18 spec, M2 acceptance report.
- T13 card 4 (combos & coupons, 85 fixtures) and T14 (property tests, 31 tests over 1000-run arbitraries) integrated. Golden fixtures 348/348, required rules 69/69. Engine changes they forced, all recorded in MENU_PRICING_SPEC: (1) combo coverage counts whole-topping units by portion × action (a DOUBLE on a 1-topping slot is half covered; new PriceComponent.countedTwelfths); (2) SUM_OF_HALVES rounds the pair once so ½A + ½A = A (HH-SUM-001…005 recomputed); (3) allocation and BOGO/FREE_ITEM/FIXED_PRICE_SET ties break by lineId, never by cart position (order-independent tax and totals); (4) FIXED_PRICE_SET shares its saving by unit price; (5) BELOW_DELIVERY_MINIMUM path is context.deliveryZoneId. CC-MIN-002 rewritten around the medium-only MONDAYMED. Open from the cards: CC-COMBO-006 double rounding (half-portion price then half credit) accepted as is; requiresManager not asserted by the fixture runner (add in T17).
- **Owner document found, intake pending:** `docs/CassidysPOSDebugReview` (86 KB, untracked, 2026-11-07 07:55) appeared during the session: a reliability and debugging playbook addressed to Fable that asks for a traceability matrix (risk/test IDs → code paths, tests, evidence, state) and a production-readiness audit. Owner (2026-11-07): it is for the end, to guide debugging and hardening once everything is built (M10 hardening / M11 pilot). Leave it untracked until then; do not act on it before M10.
- M3-T10/T11 done: a sent order opens from the board ("Edit order" for DRAFT/ACCEPTED/IN_PRODUCTION/READY, the hub's `EDITABLE_STATUSES`) in the same order screen; its buttons become "Cancel order" and "Done" (Esc), every change is a revision on the hub as before, Done returns to the board. Removing a line the kitchen already has, or cancelling past DRAFT, gets the hub's 403 `PERMISSION_DENIED {permission, overridable}` → the POS opens the manager approval sheet (PIN pad; reason = what the cashier was doing), POST /v1/auth/override → the same call again with `overrideId` (`apps/pos/src/order/OverrideSheet.tsx`, reusable for discounts and refunds in M6). Cancel asks a reason (quick picks + text). Order note: "Note" on the ticket → `FulfillmentSet` with the note, shown on the ticket. Offline: all of it queues like any other call (the override id rides in the queued body). 124 POS tests. **Checked live:** signed in as Cashier (dev), board → #6 → Edit order → removed the only line → approval sheet → owner PIN → line gone (override 201, revise 200 with overrideId); Cancel order → "Duplicate order" → approval → owner PIN → cancel 200 → back on the board without #6. Kit gaps noted: the approval sheet's PIN pad is the login one (fine); the override's `expiresAt` is not shown.
- M3-T14 open orders board done (`apps/pos/src/board`): GET /v1/orders (status groups Open / Ready / Drafts / Done / Cancelled / All asked of the hub; type and Now / Scheduled filters on the terminal), rows with number, type, status, time (or "for 5:30 PM"), items, total; tap → sheet with the lines, totals and only the next lifecycle steps, read from the domain `LIFECYCLE` table so no button the hub would refuse is offered (READY for pickup → Picked up; dine-in → Served; delivery → Out for delivery → Delivered; then Complete, which the hub refuses until paid, M6); a DRAFT opens in the order screen. Reached by the header "Orders" button, F9 (toggles), or the order-type screen; Esc returns. Refresh: every realtime order event bumps the board (any screen), plus a 30 s fallback poll. 7 board tests + shell navigation test (119 POS tests). **Checked live with two tabs on one device:** owner on the board, cashier on a second terminal; each order the cashier sent appeared on the board within milliseconds of the hub's events (probe socket: order.created + 3 order.revised, seq contiguous), Ready/Picked up steps from the board worked, the list re-sorted.
- **Finding (realtime, dev only but an M10 item):** during the first two-terminal run the board missed events. Cause: a stale hub process from the previous evening (`pnpm --filter @cassidys/app-api start`, never stopped) was still running the outbox pump against the same database and claimed 3 of 5 events, publishing them to its own, empty socket hub. Killing it fixed delivery (all 4 events of the next order arrived). Two hub processes on one database split realtime delivery silently; before the pilot the pump needs a single-instance guarantee (Postgres advisory lock per location, or every API instance publishing every event via LISTEN/NOTIFY). Logged as T-03 in OPEN_QUESTIONS tooling notes and for M10. Leftover worker-worktree Vite servers were also still running and held their folders busy; killed, folders removed.
- M3-T13 terminal outbox done (store + drainer from a worker card, accepted first time: `apps/pos/src/outbox`, 44 tests; the rest lead work). Design: the hub stays the only pricer (ADR-0004); what the terminal keeps is the *calls*. Order ids are made on the device (UUIDv7; `CreateOrderRequest.id`, 409 `ORDER_EXISTS` on a repeat), so an order started with the hub away keeps its identity. Every hub call goes hub-first; when the hub does not answer (status 0, 5xx, retryable) the call is queued in IndexedDB with the Idempotency-Key it was first sent with, the cart is folded on the terminal with the domain reducer (same code as the hub), and once an order has anything queued every later call for it queues too, so replay order = tap order and `expectedRevision` lines up (one revision per call). The queue drains on every hub probe that is not "down": oldest first, stop at the first non-answer, a real refusal marks that order stuck (banner lists it with the hub's message and a Remove button; nothing dropped on its own), other orders still go. Ticket: lines the hub has not priced show "—" and totals step aside ("Totals come from the hub…"); Send works and says "Saved on this terminal, not yet sent to the kitchen"; the builder's Done works without a price when the hub is away. The open order and the last menu are saved on the device too, so a reload or the idle lock returns to the same ticket (idle lock + re-sign-in checked live: the order came back). `docs/runbooks/hub-failure.md` written. POS 111 tests (sync client 9, ticket view 3, shell: offline start → queue → replay in order with the same keys; order entry: offline change unpriced + Send queued). **Checked live:** api killed mid-order after a priced wings line → Bread Sticks added (— price, banner "1 change … not yet sent", toast "Hub not answering") → Send (banner "3 changes", back to order type) → api restarted → within 10 s revise/submit/fire replayed 200/200/200, banner cleared; hub DB shows the order once: revisions 1–5 (draft, wings online, bread sticks replayed, submit, fire), display number allocated at submit, both lines. Known limits (runbook §Limits): no totals until the hub is back (an estimate on the terminal would need the pricing engine in the browser: H-SCOPE, not now); dev proxy turns a dead hub into 502 (light amber, not red; the queue behaves the same).
- M3-T07 order entry + M3-T08 pizza builder + T12 client integrated (`apps/pos`; the builder was a worker card, the rest lead work). Three panels: categories (F1–F8), item tiles (price range, 86 badge), live ticket from the hub snapshot (lines with kitchen modifiers, discounts, free ranch with a "No ranch" toggle via the new `ComplimentaryChanged` cart event, fees, tax, total, Discard, Send to kitchen). Every tap is an `OrderEditEvent` to POST …/revise; a 409 reloads the order and tells the cashier. Non-pizza items with options open an options sheet (size + option groups, defaults preselected, required groups gate Add); a ticket line opens quantity/edit/remove. Send = submit then FIRE (scheduled orders only submit). The builder: sizes, crust, sauce, cheese, Whole/Halves/Thirds/Quarters with a specialty per section, topping matrix with long-press for portion/extra/remove, quantity, note, and the hub's live price with its breakdown. Realtime: POST /v1/auth/ws-ticket → wss …/v1/ws?ticket=, subscribe `orders.<locationId>`, refetch the order on screen when a newer revision arrives. 53 POS tests (8 order entry, 29 builder, 1 realtime, shell updated). **Checked live** at 1024×768: Pickup → Cheese Pizza → Halves → left Combination, right pepperoni → builder showed $34.29 (owner example 1) → Done → ticket 34.29 + 3.34 tax = 37.63 with 1 free ranch → Send → "Order #1 sent" (revise/submit/fulfillment all 200, realtime ticket 201).
- Three findings from the live walk-through, all fixed with tests: (1) the idle lock fired while the builder was open and the Shell kept the builder state, so it reappeared over the next order with its callback bound to the abandoned draft → a builder now belongs to one order id and is cancelled whenever that order leaves the screen (lock, sign-out, 401, Discard); (2) both apps sent `content-type: application/json` on body-less POSTs, which Fastify answers with 400 (sign-out and the realtime ticket never succeeded live) → the content-type goes only with a body, and both fake hubs now refuse an empty JSON body like Fastify; (3) the dev database had not had `2026110605_order_counters` applied, so the first submit was a 500 → `pnpm db:migrate` applied it, and the hub now logs a warning at boot naming any pending migration (dev-setup runbook updated).
- Builder card findings kept for later: pepperoni added separately to both halves prices 21.89 + 1.55, a whole pepperoni 21.89 + 3.10 (Q-31, owner's call); `Tile` has no `shortcut` prop and `StatusHeader` does not wrap at phone width (kit backlog); the cart contract allows half-portion toppings on a thirds split (validation to tighten with T10). Toasts survive the idle lock (clear them on sign-out; small).
- M3-T06 POS shell integrated (worker card, `apps/pos`): pairing on the Numpad, PIN login on the PinPad with a staff picker, StatusHeader with hub light from /v1/health every 10 s, order-type tiles with F5–F8 (Dine-in asks a table, Future a time; Delivery is refused by the hub until zones exist, Q-06), idle lock from the session's idle timeout, 401 → login, hub-down banner, placeholder order screen with Discard. Checked live: paired with a hub code, signed in as Owner (dev), tapped Pickup → a DRAFT order appeared on the hub. Follow-ups from the card: /v1/auth/session now returns idleTimeoutSeconds; /v1/health now carries the location name (the header showed the menu document's long name); kit gaps noted (Tile has no shortcut prop; StatusHeader does not wrap at phone width). Two real-clock API tests now use an always-open menu (they failed after 23:30 on a Saturday).
- M3-T12 hub side: the WebSocket upgrade now needs a single-use 60 s ticket from POST /v1/auth/ws-ticket (paired device; signed-in employee attached when present), a connection may subscribe only to its own location's topics (kitchen stations excepted until M4), and the realtime client accepts a URL function so every reconnect mints a fresh ticket. Order events already flow through the outbox to `orders.<locationId>` (order.created / order.revised with orderId, revision, status, total, display number); the test shows two terminals receiving both within the 300 ms budget. Remaining for T12: the POS app subscribing and refreshing its order list (lands with T07/T14).
- M3-T05 touch kit integrated (`packages/ui`, worker card): tokens with 56/72 px targets and 8 px gaps (light default for glossy screens under shop light; dark theme for the KDS), Button, Tile/TileGrid (stripes, count and 86 badges), PinPad, Numpad (digit strings), actionable toasts, StatusHeader (hub/internet/printer/reader lights + queue badges), <dialog> Sheet with focus trap; gallery at `pnpm --filter @cassidys/ui dev` (launch entry `ui-gallery`). 75 tests incl. a structural 56 px check; reviewed in the browser.
- Cassidy's fixtures card integrated: 107 fixtures in `tests/pricing/fixtures/cassidys-more` (every specialty × size, appetizers, salad, sandwiches, drinks, family orders with ranch counts, ranch edge cases, eleven more split cases incl. Medium/XL versions of the owner's examples and a split with quantity 2, six refusals, six coupon placeholders). Now **134 verified / 358 placeholder, 492 total, 79/79 rules** — the M2 exit "≥50 owner-verified" is met on the owner's document (SP1 receipts never needed). Lead decisions from the card: tax rounds once per tax category (spec §10), so two mixed food+drink family orders differ by a cent from a per-order rounding and stay placeholder until the accountant confirms (Q-01); a second order coupon under the default stacking returns COUPON_STACKING (spec §7 wording corrected); FIXED coupons land on eligible lines only.
- Admin sign-in (4a9b055): the editor pairs the computer once (pairing code → device token in localStorage) and signs staff in by PIN (token in sessionStorage); a 401 anywhere returns to the PIN screen with the reason. Checked live against the hub serving the real menu: paired with a `pnpm hub:pair` code, signed in as Owner (dev), editor showed 28 items / 60 modifiers / 7 coupons with the owner's prices. Live quote of owner example 1 (half Combination / half pepperoni, Large) through POST /v1/orders/quote: 34.29 + 3.34 tax = 37.63, 1 free ranch. Two cards running: Cassidy's fixtures (`tests/pricing/fixtures/cassidys-more`) and the M3-T05 touch kit (`packages/ui`).
- **Real menu intake (2026-11-07).** Owner document `docs/discovery/CASSIDYS_MENU_AND_PRICING.md` → Q-01…Q-05 answered or narrowed, Q-26…Q-30 added; ADR-0011 (split pizzas priced as the most expensive section). Contracts: `CartLine.sections` replaces `halves` (style HALVES/THIRDS/QUARTERS + parts), policies `splitPricing` (MAX_SECTION default), `partialToppingPricing` (FLAT_HALF default), `sectionStyles`; `variant.allowsSections`; `modifier.sizeKeys`; `menu.complimentary` + `cart.declinedComplimentary` + `quote.complimentary` (free ranch). Engine: section validation and MAX_SECTION pricing (cheaper sections on the ticket at 0), FLAT_HALF portions, per-size modifier availability, complimentary stage. `packages/testing/src/menu/cassidys-menu.ts` holds the real menu (TO CONFIRM items absent; status placeholder until Q-26…Q-30 close); dev seed publishes it. Fixtures: 37 verified (`tests/pricing/fixtures/cassidys`: base and one-topping per size, specialties, pan, the eleven split examples, refusals, free ranch); 67 placeholder fixtures migrated to sections with their old policies pinned; 387 total, 79/79 required rules. Admin policy editor shows the new options (no login screen yet, see T16 follow-up).
- M3-T03/T04 done: fulfillment state machine as a table (`packages/domain/src/orders/lifecycle.ts`; inline-snapshot test pins every legal status × event × fulfillment-type arrow; COMPLETED needs PAID/COMPED), reducer applies lifecycle events and freezes the cart after READY, `businessDate(at, timeZone, cutoff)` (Q-14 default 04:00; DST/month/year tests), `order_counters` with a row lock inside the submit transaction (12 concurrent submits → 1…12), `ORDER_NUMBERING=DAILY|CONTINUOUS` (Q-15). Routes: POST /v1/orders/:id/submit (re-prices at the moment of sale, sets submittedAt, allocates the number), /cancel (draft: anyone; later: ORDER_CANCEL or override; reason required), /fulfillment {action} (FIRE needs ORDER_CREATE, READY needs KITCHEN_BUMP). Voiding a line once the kitchen has it needs ORDER_VOID_SENT or a manager override, which is spent once. 409 ILLEGAL_TRANSITION / WRONG_FULFILLMENT_TYPE / PAYMENT_REQUIRED. Lifecycle steps keep the quoted total (no re-pricing after submit). Tests: domain 9 (lifecycle, business date), API 7 (63 total). Note: OrderSubmitted goes straight to ACCEPTED for staff channels; WEB/AI_PHONE acceptance (NEEDS_REVIEW) arrives with M7/M8.
- M3-T02 done: roles/permissions as data (`roles` table seeded from `packages/domain/src/staff/roles.ts`, equality pinned by a test), `employees` (scrypt PIN hashes, per-employee lockout), `devices` lockout columns, `device_pairing_codes`, `staff_sessions` (hashed bearer tokens; idle 120 s + absolute 12 h, configurable), `manager_overrides`. `AuthService` + `installAuth` preHandler (route opt-in `config.auth`, runs before idempotency), routes: POST /v1/devices/register (pairing code → device token), POST /v1/devices/pairing-codes, GET /v1/devices, POST /v1/devices/:id/revoke, GET /v1/auth/employees (device), POST /v1/auth/pin (device → session), GET /v1/auth/session, POST /v1/auth/logout, POST /v1/auth/override (second PIN, audited), GET/POST /v1/staff, POST /v1/staff/:id/pin, POST /v1/staff/:id/deactivate. Admin menu routes now need MENU_VIEW/EDIT/PUBLISH; orders need ORDER_CREATE/EDIT and record the session as the actor (the `actor` body field is gone). Wrong PIN ×5 locks the device 5 min (423 DEVICE_LOCKED, audited). `pnpm db:seed` creates dev staff (owner PIN 1234, cashier 2345; placeholders, dev DB only) and prints a pairing code; `pnpm hub:pair` prints one on demand. Tests: 3 crypto, 2 roles, 7 auth routes (56 API tests total). **Follow-up:** the admin editor (T16) has no login screen yet, so against the live hub it now gets 401 until a PIN login + device pairing UI lands (do it with M3-T06, sharing the POS login components). Production bootstrap of the first owner PIN is a CLI task for M10's security review (today: seed, dev only).
- M3-T01 done: `packages/contracts/src/order.ts` (events, envelope, snapshot, create/revise bodies), pure reducer in `packages/domain/src/orders` (5 tests), migration `2026110603_orders` (orders, order_revisions, order_events, order_lines, order_line_modifiers, order_adjustments; append-only triggers on events and revisions; partial unique index for display numbers), `OrderStore` (lock row → check expectedRevision → append events with gapless seq → append snapshot → rewrite projection → outbox `orders.<locationId>`; 5 Postgres tests incl. 5 concurrent writers → exactly one wins), `OrderService` + routes POST /v1/orders, GET /v1/orders, GET /v1/orders/:id, POST /v1/orders/:id/revise (Idempotency-Key required; 409 ORDER_REVISION_CONFLICT, 422 ORDER_EVENT_INVALID with event index, 422 ORDER_NOT_PRICEABLE with pricing errors; 5 route tests). Design notes: one `revision` per accepted revise call is the optimistic lock (BLUEPRINT §10.1 lists both `current_revision` and `version`; one number serves both until a reason appears); the menu version is pinned at creation and reused on every revise; lifecycle events (OrderSubmitted/OrderCancelled) are in the contract and reducer but not yet exposed by a route (T03/T11); employees are null until T02. The idempotency probe test moved off `/v1/orders` (now a real route).
- **M2 closed (self-review).** `docs/milestones/M2-acceptance.md`: exit criterion met except the ≥50 owner-verified fixtures (T17, owner-paced); 950 tests; quote p95 2.7 ms; live publish exercised (version 2). Next: M3-T01.
- T16 integrated (f3e1687): Vite + React admin editor, 18 tests, workspace deps replace the worker's path aliases. Smoke-tested in a real browser against the live hub: loaded draft revision 1 (17 items, 41 modifiers), changed a topping price, saved (revision 2), Changes tab showed "Pepperoni large price $2.00 → $9.99", reverted and saved (revision 3), Changes tab showed no differences; hub draft confirmed. Worker worktrees removed; `.claude/launch.json` added (api on 4000, admin on 5174).
- Checkpoint 3 efficiency review (owner asked): repeated inner-loop chains and quoting slips cost turns → added scripts/dev/check-pkg.mjs (format+typecheck+lint+test for named packages, compact) and scripts/ship.mjs (pnpm check + format:check → commit from a message file, never on red). Rules going forward: edit scripts live in the scratchpad as files (no inline backticks); format before exact-string edits or use formatting-tolerant replacements; one `pnpm ship` per task instead of a hand-typed chain. Quality gates unchanged.
- Checkpoint 2: M2-T06 specialties (dfafa7f), T07 half-and-half (e9192cb), T08 combos (d0f98a8), T09 coupons (11f4a0f), T10/T11 rules+hours+fees (66cbed3), T12 fixture runner (14d99c4), T15 endpoints + db:seed (34baa82), admin menu API (c91d8f0). Pricing 80 tests; API 43.
- Checkpoint 2 decisions: coupon minimums on the gross subtotal; combo coverage = BASE + INCLUDED (group defaults) + included-topping units, extras stay charged; FIXED_PRICE_SET gained setSize; delivery.taxCategoryId; past-midnight windows spill into the next day for rules/combos/coupons; LOCATION_ID is a slug resolved to the locations row on startup; quote failures are HTTP 200 ok:false (structured), malformed bodies 400.
- Checkpoint 2 delegation: 5 cards out (T13 ×4 areas, T14 property tests).
- Done: M2-T01 (contracts menu/cart/quote, menu_drafts/menu_versions, MenuStore; ADR-0010 menu as versioned document), M2-T02 (placeholder menu + menuBuilder, worker card), M2-T03 (engine core), M2-T04/T05 (portions, actions, toppingCount; contract extensions: selector sizeKeys, combo upgrade categoryId, combo time windows).
- Commits: 70d0e63 gate docs · b2d57fd T01 · 1dbe747 deps · ca002dc T03 · df1ee47 T02 · 54a5dca T04/T05.
- Decisions: menu stored as versioned JSON document (ADR-0010); partial-portion price = whole × fraction × (halfFactor ÷ ½); EXTRA = presence + extraCountsAsToppings portions, DOUBLE = doubleCountsAsToppings; toppingCount in twelfths; zod 4: use .prefault({}) for object defaults, z.partialRecord for optional enum-keyed records.
- Delegation: 1 card (M2-T02) accepted first time.
- Next: finish M2-T06 (see Current task), then T07…T18 in order; cards for T13 fixture areas and T16 admin UI once T12/T15 contracts are frozen.


### 2026-11-07 · Session 2 · M1 close · Fable 5.1 as lead
- Done: Docker Desktop 4.98 + WSL2 installed (owner approved); dev Postgres up via compose; M1-T04 verified (migration applied, 9 DB tests); M1-T09 idempotency middleware; M1-T10 outbox queue + worker + realtime pump; M1-T14 backup/restore/verify; M1 acceptance report.
- Commits: e6aeb4f T04 verified · 24d885b test infra · 2024286 T09 · 782e3d9 T10 · 47240f6 T14 · 17b1a14 turbo env fix · 058ff97 env wiring · docs.
- Tests: 431 across 28 workspaces, 0 skipped with a database (fresh clone). Boundaries 18/18.
- Decisions: outbox primitives live in packages/database (OutboxQueue/OutboxWorker); the API pumps realtime topics in-process, services/worker owns the rest. Tests get a database per suite (ensureTestDatabase) because Turbo runs packages in parallel. Locally tests use TEST_DATABASE_URL only; CI uses DATABASE_URL with CI=true. Kysely's FileMigrationProvider replaced (Windows file:// URLs).
- Bugs found by verification, fixed: Turbo strict env stripped DATABASE_URL/TEST_DATABASE_URL from test tasks (would have skipped DB tests in CI); Fastify plugin encapsulation hid the idempotency hooks until installed on the root instance.
- Questions raised: none new. T-02 resolved.
- Delegation: none this session (all tasks were DB-coupled or small).
- Next: owner sign-off on M1 → M2-T01 menu schema, M2-T02 placeholder menu, M2-T03 engine core (parallel-friendly: fixtures by area per playbook §6). Optional: GitHub remote so CI runs.
- Notes for next session: start Claude Code inside C:\Dev\cassidys-pos so pos-* agents register. Docker Desktop must be running for DB tests (`docker compose -f infra/local/docker-compose.yml up -d`). `.env` on this PC has DATABASE_URL and TEST_DATABASE_URL set.


### 2026-11-07 · Session 1 · M1 (+M0 kit) · Fable 5.1 as lead
- Done: M1-T01, T02, T03, T05, T06, T07, T08, T11, T12, T13, T15; M0-T01, T02, T03. M1-T04 built (compose, Kysely, migrator, foundation migration, tests) but its DB integration tests have not run: no PostgreSQL on this machine.
- Commits: aaedd28 setup · 69d06ee T01 · 5a1864b T02 · 11c8f66 T03 · b4b6a13 T05 · a00cd47 T08 · 32135f7 T07 · 54cb18b fix · 109324f T06 · dc44a92 T11 · e4757bd T04 · 90c85b3 T12/13/15 · M0 kit commit (see log).
- Tests: ~400 across 28 workspaces (domain 330 incl. 20 property tests; api 18 incl. 6 live-socket realtime tests; testing 23; realtime 7; database 3 + 6 skipped without DB). Boundaries 18/18. Live boot of the hub API verified on :4099.
- Decisions: ADR-0001…0009 written. TypeScript pinned to 6.x (typescript-eslint supports <6.1; TS 7 is npm latest). New workspace `packages/realtime` (WebSocket client) added to §7 layout. Order-level coupon allocation across tax categories: proposed proportional/largest-remainder (`allocateByAmounts`) — confirm in M2-T11. Money: even splits give leftover cents to the last shares; weighted splits use largest remainder with ties to the earlier index (both documented in code).
- Questions raised: follow-ups appended to Q-03, Q-04, Q-05 from the pricing-spec draft. Tooling note on TS 7 added to OPEN_QUESTIONS.
- Delegation: 4 cards issued (M0 kit, T06, T07, T12/13/15); 4 accepted first time; 0 rejected; each integrated by the lead after verifying no commits and owned paths only. Lesson: project agents in `.claude/agents/` register only when Claude Code starts inside the project folder; otherwise inline the agent file into a general-purpose agent (works identically). Lesson: never `git add -A` while a worker's output is being integrated — stage by path.
- Next: install PostgreSQL (owner choice) → run `pnpm db:migrate` + `pnpm --filter @cassidys/database test` → M1-T09 idempotency middleware → M1-T10 outbox worker → M1-T14 backup PoC → M1 acceptance report. In parallel, M2-T01/T02/T03 (menu schema, placeholder menu, engine core) need no DB.
- Notes for next session: `pnpm check` is the gate (also runs boundaries). Hook installs via `pnpm install` (prepare script). Workers need `pnpm install --frozen-lockfile` in their worktree. Use `node scripts/ci/summarize.mjs <cmd>` for compact test output.

### 2026-11-06 · Session 0 · Setup (Claude Opus 5.5, PM)
- Done: project folder, 6 project skills, BLUEPRINT.md, PROGRESS.md, OPEN_QUESTIONS.md, CLAUDE.md
- Decisions: Stripe Terminal (server-driven); PostgreSQL on hub; printer profile abstraction
- Next: M1-T01 (repo init); send owner questionnaire (M0-T01)
