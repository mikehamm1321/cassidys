# Cassidy's POS — Master Blueprint & Build Plan

> **Status:** v1.2 · 2026-11-10 · Owner: Michael (Cassidy's Pizza) · Builders: Claude Fable 5 (Claude Code) and Codex, one lead at a time
> **Review 2026-11-10 (owner asked whether this file is still needed): kept.** The lead can build without the architecture chapters (the code, the specs in `docs/specifications/` and the ADRs now say more than §5–§14 do), but three things live only here: the task list with acceptance rules (§17), the principles and human gates (§4, §16.3), and the section numbers that about 300 code comments, tests and runbooks cite (one test reads §15.4). Where a chapter and the code disagree, the code and its spec are current; fix the chapter when you touch that area. §17 is the part to keep exact.
> **Source material:** ChatGPT market research & spec (2026-11-06), Gemini architecture notes, and project decisions made in Claude Code sessions.
> This file is the **anchor**. When anything conflicts, the precedence order is:
> 1. The owner's explicit instruction in chat
> 2. `docs/decisions/` ADRs (newer wins)
> 3. **This blueprint**
> 4. Project skills in `.claude/skills/` (Codex reaches them through entry points in `.agents/skills/`)
> 5. Existing code
>
> If you (Fable) find a conflict between levels 3–5, don't silently pick one. Fix the lower-precedence one, or log it in `docs/OPEN_QUESTIONS.md` if it needs the owner.

---

## Table of contents

0. [How Fable uses this document](#0-how-fable-uses-this-document)
1. [Mission, scope and definition of success](#1-mission-scope-and-definition-of-success)
2. [What we know today](#2-what-we-know-today)
3. [Market benchmark and parity checklist](#3-market-benchmark-and-parity-checklist)
4. [Non-negotiable principles](#4-non-negotiable-principles)
5. [System architecture](#5-system-architecture)
6. [Technology stack and decision log](#6-technology-stack-and-decision-log)
7. [Repository layout and module boundaries](#7-repository-layout-and-module-boundaries)
8. [Domain model, state machines and events](#8-domain-model-state-machines-and-events)
9. [Pricing engine specification](#9-pricing-engine-specification)
10. [Data model](#10-data-model)
11. [API contracts](#11-api-contracts)
12. [Hardware and devices](#12-hardware-and-devices)
13. [UI / UX specification](#13-ui--ux-specification)
14. [Security, privacy and compliance](#14-security-privacy-and-compliance)
15. [Quality: testing, performance and definition of done](#15-quality-testing-performance-and-definition-of-done)
16. [Fable work protocol (the build loop)](#16-fable-work-protocol-the-build-loop)
17. [Milestones M0–M12 with tasks](#17-milestones-m0m12-with-tasks)
18. [Restored features and explicit exclusions](#18-restored-features-and-explicit-exclusions)
19. [Risk register](#19-risk-register)
20. [Glossary](#20-glossary)
21. [Templates](#21-templates)

---

## 0. How Fable uses this document

You will build this system across many sessions. You will not remember earlier sessions. These files are your memory:

| File | Purpose | You update it? |
|---|---|---|
| `docs/BLUEPRINT.md` (this) | What to build and why; milestones and tasks | Only through an ADR or with owner approval |
| `docs/PROGRESS.md` | Task checklist, current task, session log | **Every session** |
| `docs/OPEN_QUESTIONS.md` | Owner decisions needed (`Q-xx`) and their answers | When you hit an unknown or get an answer |
| `docs/decisions/ADR-*.md` | Architecture decisions with reasons | When you make or change a significant decision |
| `docs/milestones/M*-acceptance.md` | Proof each milestone met its exit criteria | At milestone close |
| `docs/DELEGATION_PLAYBOOK.md` | When/how to use parallel helper agents; task card | When delegation rules change |
| `docs/FABLE_PROMPT.md` | The session prompt the owner pastes to start each session | Owner-owned |
| `AGENTS.md` (`CLAUDE.md` points to it) | Short orientation + work-loop summary | Rarely |
| `.claude/skills/*` | Detailed rules per domain (printing, payments, offline, domain, testing) | When a rule changes (with ADR) |

**Every session, in this order:**
1. Read `AGENTS.md`, then `docs/PROGRESS.md` (current milestone, current task, last session's notes).
2. Read only the blueprint sections that the current task references, plus the relevant skill(s).
3. Follow the build loop in [§16](#16-fable-work-protocol-the-build-loop).

**Reading rules:**
- Task IDs look like `M2-T07`. Owner questions look like `Q-03`. Decisions look like `ADR-0004`. Use these IDs in commits, code comments (sparingly), and PROGRESS notes.
- "*(confirm Q-xx)*" means the behavior depends on an owner answer. Build it **configurable**, use the stated default, mark the fixture as `placeholder`, and never present the default as Cassidy's real policy.
- "MUST / MUST NOT" are hard rules. "SHOULD" means do it unless an ADR says otherwise.

---

## 1. Mission, scope and definition of success

### 1.1 Mission
Replace SelbySoft SP1 at Cassidy's Pizza with an owned, pizza-specific POS. It must be **faster for staff, impossible to knock offline with an internet outage, exact with money**, and the single hub for every order channel: counter, phone, the AI phone agent, the website, and the restored marketplace integrations (M8-T11).

### 1.2 Why (business drivers)
- Escape recurring SaaS/legacy fees and processor lock-in (the owner keeps Echelon and its own card terminals, ADR-0014; the payment adapter allows switching later).
- Make the existing Claude phone agent submit structured orders to an API we own, instead of writing XML into SelbySoft folders.
- Connect sales to ProfitPlus inventory/recipe data automatically.
- Keep location-scoped data isolation; second-shop provisioning and commercialization are excluded by the owner.

### 1.3 In scope (full program)
Order entry, pizza builder and pricing, kitchen printing and KDS, customer CRM and caller lookup, delivery dispatch and driver settlement, payments (standalone Echelon Cash/Credit records + hosted online), cash management and daily close, staff/permissions/time clock, AI phone order API, online ordering, inventory and food cost (ProfitPlus), reporting/accounting export, reliability/backups/monitoring, and the restored single-shop features in §18. Multi-location remains explicitly excluded.

### 1.4 Definition of success
The program succeeds when **all** are true:
1. Cassidy's runs **4 consecutive weeks** on the new POS as the system of record, with zero unexplained lost orders, zero duplicate charges, and daily close balanced to the cent against processor settlement evidence and counted cash (counting policy Q-40).
2. Median time to ring up a typical delivery order (returning customer, 2 pizzas with modifiers, 1 side) is **≤ SP1's median**, measured during M11.
3. The AI phone agent submits orders natively through `/v1/integrations/ai-orders`, and SelbySoft XML is retired.
4. A full internet outage during service causes no stop in order-taking, printing or kitchen flow.
5. All restored single-shop features pass their acceptance criteria before M11; location isolation remains enforced, while second-shop provisioning is excluded (M12).

### 1.5 Scope boundaries
The owner restored postponed single-shop features to the pre-production sequence (Q-59).
See [§18](#18-restored-features-and-explicit-exclusions) for their task IDs and the explicit
removals that remain outside this project. No discretionary post-go-live parking remains.

---

## 2. What we know today

| Fact | Source | Confidence |
|---|---|---|
| Current POS is **SelbySoft SP1**; staff are fluent in its order-entry flow | Owner / ChatGPT research | High |
| Business is **delivery/carryout heavy** | ChatGPT research | Medium — *(confirm Q-20)* |
| Kitchen printers are **Star TSP100** series (exact model/interface unknown) | ChatGPT research | Medium — *(confirm Q-08)* |
| Terminals are existing Windows PCs (count unknown) | ChatGPT research | Medium — *(confirm Q-08)* |
| An **AI phone agent** exists (Claude + LiveKit + Twilio), currently handing orders to SelbySoft via XML files | ChatGPT research | Medium — *(confirm Q-12)* |
| **ProfitPlus** is the owner's inventory/recipe system | ChatGPT research | Medium — *(confirm Q-13)* |
| Location may be **Watsonville, CA** (appears only in an illustrative payload) | ChatGPT example | **Low** — *(confirm Q-01)* |
| Card processor: **Echelon Payments** on the shop's standalone terminals; the POS records Cash or Credit; online orders pay through Echelon (decided, ADR-0014; replaces the Stripe Terminal choice of 2026-11-06) | Owner, 2026-11-10 | High |
| Architecture: **local-first** with a shop hub (decided) | Project decision | High |

**Unknowns that block real (non-placeholder) data:** menu and prices, pricing policies, hardware details, tax rate, SelbySoft data export. All are tracked in `docs/OPEN_QUESTIONS.md`. **Placeholders let work continue; they never ship to production.**

---

## 3. Market benchmark and parity checklist

### 3.1 Reference systems (from research; capabilities as documented by vendors)
| System | What to learn from it |
|---|---|
| **Microworks Prism** | Back-office depth: portion pricing incl. thirds/quarters, doubles pricing, ideal-vs-actual food cost, labor scheduling, cash balancing, driver tools |
| **SpeedLine** | Fastest order entry: topping matrix, delivery zones, map dispatch, order grouping, promised-time calculation, delayed orders, repeat-order recall |
| **HungerRush** | Omnichannel: unified online/phone/POS, stacked modifiers, combo logic, KDS, driver tracking, OrderAI (AI phone → POS) |
| **Thrive** | Independent-pizzeria simplicity: central menu/availability sync, one system instead of many |
| **SelbySoft SP1** | **Usability baseline.** Visual pizza ordering, caller ID, last-order recall, KDS/printing, delivery quotes, time-based pricing, permissions |

### 3.2 Parity checklist (must have before replacing SP1)
Each line maps to a task. A line is done only when its task's acceptance test passes.

- [ ] Pizza portions: whole / left / right *(+ thirds/quarters configurable)* → M2-T04
- [ ] Extra / light / no / substitute / double → M2-T05
- [ ] Specialty pizzas with included toppings and substitution credit → M2-T06
- [ ] Half-and-half specialty pricing policy → M2-T07
- [ ] Combos/specials with slots and upgrades → M2-T08
- [ ] Coupons (fixed, %, BOGO, multi-item, exclusions, stacking rules) → M2-T09
- [ ] Time-based pricing (lunch specials, day-of-week) → M2-T10
- [ ] Caller ID + customer lookup + last-order recall → M5-T02, M5-T04
- [ ] Multiple addresses per customer, notes, delivery instructions → M5-T01
- [ ] Delivery zones, fees, minimums, quotes → M5-T05
- [ ] Driver dispatch, grouped runs, driver cash banks and settlement → M5-T07–T10
- [ ] Kitchen printing by station + KDS → M4
- [ ] Multiple tenders, split checks, tips, refunds → M6
- [ ] Employee permissions, manager overrides, time clock → M3-T02, M6-T10, M9-T08
- [ ] Shift close and daily close → M6-T11, M6-T12
- [ ] Customer history import from SP1 → M5-T11
- [ ] Order-entry speed ≥ SP1 → M11-T03

---

## 4. Non-negotiable principles

These outrank feature requests. Violating one is a blocking defect.

1. **Local-first.** The shop hub is the authority for in-store operations. Internet loss MUST NOT stop order-taking, printing or the kitchen.
2. **One pricing engine.** Every channel (POS, AI, web, admin preview) prices through `packages/pricing`. Clients MUST NOT compute authoritative totals.
3. **Integer cents.** All money is integer cents (`bigint`/`integer` in DB, `number` safe-integer in TS, validated). No floats, ever.
4. **Separate state machines.** Fulfillment state, payment state and production state are independent and enforced server-side.
5. **No card data.** Card numbers/CVV/PIN never enter our software. In the shop, cards touch only the shop's Echelon terminals (ADR-0014); online, only the processor's hosted page or fields.
6. **Durable side effects.** Printing, syncing, webhooks and notifications go through durable queues with idempotency. Nothing is fire-and-forget.
7. **Append-only history.** Orders are revised, never silently overwritten. Financial records are never hard-deleted. Corrections are compensating entries.
8. **Snapshot at sale.** Finalized order lines store names, prices, tax treatment and recipe version as they were at sale time.
9. **Idempotent writes.** Every external-facing write accepts an `Idempotency-Key`. Retries MUST NOT duplicate orders, tickets or charges.
10. **Tests gate progress.** No task is done without automated tests. No milestone closes without its acceptance report.
11. **Configurable policy, not hard-coded guesses.** Anything marked *(confirm Q-xx)* is a config value with a labeled placeholder default.
12. **Location-scoped data.** Every operational row carries `location_id` from day one.

---

## 5. System architecture

### 5.1 Topology

```
                         ┌──────────────────────── CLOUD (control plane) ───────────────────────┐
                         │  Cloud API · Managed Postgres · Online ordering site · Admin/reports │
                         │  Provider webhook relay · Backups (encrypted) · Monitoring          │
                         └───────────────▲───────────────────────────────▲──────────────────────┘
                                         │ outbound-only sync (HTTPS)     │ Hosted provider API
                                         │ (hub initiates; no inbound)    │
┌─────────────────────────────── SHOP LAN (operating plane) ─────────────┼───────────────────────┐
│                                                                        │                        │
│   ┌──────────────────────────── SHOP HUB (Windows mini-PC) ────────────┴──────────────────┐     │
│   │  apps/api (Fastify)  ·  PostgreSQL  ·  packages/pricing  ·  services/worker           │     │
│   │  services/hardware (print spooler, drawer)  ·  services/sync (outbox → cloud)         │     │
│   │  WebSocket hub  ·  local backups every 5 min                                          │     │
│   └───────▲───────────────▲─────────────────▲───────────────────▲─────────────────────────┘     │
│           │ HTTPS+WS      │ HTTPS+WS        │ HTTPS+WS          │ raw TCP 9100 / Star protocol  │
│   ┌───────┴──────┐ ┌──────┴──────┐  ┌───────┴──────┐   ┌────────┴────────┐                     │
│   │ POS terminals│ │ Kitchen KDS │  │ Dispatch     │   │ Thermal printers│── cash drawer (RJ12) │
│   │ (kiosk/PWA)  │ │ screens     │  │ screen       │   │ kitchen/counter │                     │
│   └──────────────┘ └─────────────┘  └──────────────┘   └─────────────────┘                     │
│                                                                                                 │
│   Standalone Echelon terminals ── provider network; staff record Cash/Credit in POS            │
└─────────────────────────────────────────────────────────────────────────────────────────────────┘
        Driver phones (M5+/P1 app) ── internet ──► Cloud API ──sync──► hub
```

**Key facts:**
- In-person cards use standalone Echelon terminals; the hub records the tender without controlling the terminal or handling card data (ADR-0014). Terminal connectivity and recovery follow the processor's documented policy. Online cards use approved hosted pages/fields and verified provider results; Q-57 gates that adapter. The existing Stripe Terminal adapter remains disabled regression coverage.
- The hub initiates all cloud traffic (outbound only). No inbound ports are opened on the shop network.
- Online orders are accepted in the cloud and pulled down by the hub. **If the hub hasn't checked in for 60 s, the cloud MUST auto-pause online ordering** (and the AI agent gets a "store offline" answer), so no customer is told an order was accepted that the kitchen never sees.

### 5.2 Failure-mode matrix (what MUST happen)
| Failure | Behavior | Owner-visible signal |
|---|---|---|
| Internet down | Ordering, printing, KDS and dispatch continue. Standalone terminal use follows confirmed processor policy (Q-09); record Credit only after terminal confirmation. Online ordering auto-pauses. Outbox queues. | Internet-offline banner and outbox backlog; do not infer the standalone terminal's payment result from hub connectivity |
| Hub down | Terminals keep the open cart and an IndexedDB outbox; new submits queue locally with a "not yet sent to kitchen" warning; recovery procedure in `docs/runbooks/hub-failure.md` | Red banner "The hub is not answering"; queued count |
| Hub disk failure | Restore from latest local backup (≤5 min old) or cloud backup onto spare hardware within 15 min (runbook) | Monitoring alert |
| Printer offline / out of paper | Job stays queued, retried; after 2 failures alert terminal and offer reroute to backup printer | Print Manager shows failed jobs |
| Hosted provider response lost mid-payment | Resolve the durable attempt using provider status and the original idempotency identity before retrying; never charge again blindly | "Checking payment…" state, then resolved; adapter-specific evidence required |
| Duplicate webhook | Inbox dedupe by event ID | None (logged) |
| Two terminals edit one check | Event merge; conflicting payments → manager exception queue | Exception badge |
| Power loss | Postgres crash-safe; terminals resume; unprinted jobs re-queue on boot | Startup self-check report |
| Clock skew / DST | Server time authoritative; business date from location cutoff *(confirm Q-14)* | — |

### 5.3 Network
- Separate SSID/VLAN for payment readers; separate guest Wi-Fi; POS LAN not reachable from guest.
- Hub, printers and terminals on static IPs or DHCP reservations, recorded in `HARDWARE_INVENTORY.md`.
- Hub serves the POS over HTTPS with a locally trusted certificate (needed for PWA/service workers on non-localhost).

---

## 6. Technology stack and decision log

### 6.1 Stack (decided unless marked)
| Layer | Choice | Notes |
|---|---|---|
| Language | TypeScript (strict) everywhere | Shared types end to end |
| Monorepo | pnpm workspaces + Turborepo | One `pnpm test`, cached builds |
| Frontend | React + Vite, PWA, Chrome/Edge kiosk mode | Touch-first; no native install on terminals |
| UI state | Zustand (local UI) + TanStack Query (server state) | Server is source of truth |
| Styling | CSS variables + a small in-repo component kit (`packages/ui`) | Large touch targets, high contrast |
| Hub API | Node.js LTS + Fastify | Runs as a Windows service |
| Validation / contracts | Zod schemas in `packages/contracts`; OpenAPI generated from them | Same schema validates client, server, AI |
| Hub DB | **PostgreSQL** (17+) on the hub | Transactions, concurrency, reporting. Supersedes SQLite in earlier notes (ADR-0002) |
| Query layer | Kysely + SQL migrations (`packages/database/migrations`) | Typed, reviewable SQL |
| Real-time | WebSockets (Fastify websocket), topic channels | Terminals, KDS, dispatch |
| Client offline | IndexedDB (via Dexie): menu cache + outbox | For hub-unreachable moments |
| Jobs | Postgres-backed durable queue (outbox table + worker, e.g. graphile-worker or pg-boss) | Print, sync, notifications |
| Printing | `services/hardware`: printer profiles (ESC/POS, StarPRNT/Star Line, Star Graphic raster) | See §12 |
| Payments | Recorded Cash/Credit for standalone Echelon; `packages/payments` provider boundary for approved hosted online payments | Q-57 provider evidence; existing Stripe adapter disabled under ADR-0014 |
| Cloud | *(decide in M7/M8 ADR, Q-19)* managed Postgres + container host | Not needed until M7 |
| Auth (staff) | PIN → short-lived session token bound to terminal device ID | Device registration required |
| Auth (customers) | Managed identity provider *(decide M8)* | Separate from staff auth |
| Testing | Vitest (unit/integration), Playwright (E2E), custom rush simulator | §15 |
| Observability | pino structured logs, health endpoint, `system_health_events`, cloud alerting in M10-T07 after approved hosting | |
| Packaging | Versioned installer for hub (service + Postgres + migrations), rollback script | M10 |

### 6.2 Decision log (initial ADRs — Fable writes these files in M1-T02)
| ADR | Decision | Status |
|---|---|---|
| ADR-0001 | Local-first hub architecture, cloud as control plane | Accepted |
| ADR-0002 | PostgreSQL on hub (replaces SQLite mention in `local-first-pos` skill) | Accepted |
| ADR-0003 | Stripe Terminal server-driven integration behind `PaymentProvider` adapter | Accepted; superseded for the shop by ADR-0014 (kept in code, switched off) |
| ADR-0014 | In-person cards on the shop's Echelon terminals; the POS records Cash or Credit; online payments through Echelon | Accepted |
| ADR-0004 | Single authoritative pricing engine package, pure functions | Accepted |
| ADR-0005 | Event-sourced order revisions + relational read model | Accepted |
| ADR-0006 | Printer profile abstraction (ESC/POS + Star modes) | Accepted, models TBD (Q-08) |
| ADR-0007 | Monorepo, TypeScript, pnpm, Fastify, React | Accepted |
| ADR-0008 | Cloud provider | **Open** (Q-19) — decide before M7 |
| ADR-0009 | Card offline policy | **Open** (Q-09) — default cash-only |

---

## 7. Repository layout and module boundaries

```
cassidys-pos/
├── AGENTS.md                    # CLAUDE.md points to it
├── .claude/skills/              # Project skills (see AGENTS.md for list; .agents/skills/ has Codex entry points)
├── apps/
│   ├── api/                     # Hub API (Fastify), WebSocket hub, provider boundary
│   ├── pos/                     # Employee touchscreen (React PWA)
│   ├── kds/                     # Kitchen display
│   ├── admin/                   # Menu editor, settings, reports, manager console
│   ├── ordering/                # Public online storefront (M8)
│   ├── driver/                  # Driver web app (P1)
│   └── cloud-api/               # Cloud control plane (M7+)
├── packages/
│   ├── domain/                  # Entities, state machines, events, business rules (pure)
│   ├── pricing/                 # PricingEngine (pure, no IO)
│   ├── contracts/               # Zod schemas: API, events, WebSocket messages
│   ├── database/                # Kysely types, migrations, seed + fixtures
│   ├── payments/                # PaymentProvider interface + Stripe adapter + fake
│   ├── printing/                # Ticket layout → bytes per printer profile (pure)
│   ├── ui/                      # Shared touch components
│   ├── realtime/                # Hub WebSocket client: topics, seq tracking, reconnect, resync
│   ├── integrations/            # AI order adapter, ProfitPlus, accounting export
│   └── testing/                 # Fakes (printer, clock, Stripe), builders, rush simulator
├── services/
│   ├── hardware/                # Print spooler daemon, drawer kick, device health
│   ├── worker/                  # Durable job runner
│   └── sync/                    # Outbox → cloud, inbox ← cloud
├── tests/
│   ├── pricing/                 # Golden fixtures (JSON) + runner
│   ├── e2e/                     # Playwright
│   ├── reliability/             # Outage, restart, duplicate scenarios
│   └── performance/             # Load + rush simulation
├── infra/
│   ├── local/                   # docker-compose for dev Postgres; hub install scripts
│   └── cloud/                   # IaC (M7+)
└── docs/
    ├── BLUEPRINT.md · PROGRESS.md · OPEN_QUESTIONS.md
    ├── decisions/               # ADRs
    ├── specifications/          # MENU_PRICING_SPEC, PAYMENTS_SPEC, ...
    ├── milestones/              # Acceptance reports
    ├── discovery/               # M0 outputs
    └── runbooks/                # Ops procedures
```

### 7.1 Dependency rules (enforced by lint, M1-T05)
- `packages/domain`, `packages/pricing`, `packages/printing` are **pure**: no network, DB, filesystem, `Date.now()` (inject a clock), or randomness (inject an ID generator).
- `packages/contracts` depends on nothing but Zod.
- Apps depend on packages; packages never depend on apps.
- Only `apps/api` and `services/*` touch Postgres. Only `packages/payments` imports the Stripe SDK. Only `services/hardware` opens printer sockets.
- UI apps talk to the hub only through `packages/contracts`-typed clients.

---

## 8. Domain model, state machines and events

### 8.1 Core entities
`Location`, `Terminal/Device`, `Employee`, `Role`, `MenuVersion`, `Category`, `MenuItem`, `ItemVariant` (size), `ModifierGroup`, `Modifier`, `Combo`, `PriceRule`, `Coupon`, `TaxCategory`, `Customer`, `CustomerAddress`, `Order`, `OrderRevision`, `OrderLine`, `LineModifier`, `Adjustment` (discount/fee), `ProductionTicket`, `PrintJob`, `DeliveryZone`, `DeliveryRun`, `Driver`/`DriverShift`, `Payment`, `Refund`, `Tip`, `CashDrawer`, `CashMovement`, `Shift`, `BusinessDay`, `GiftCardAccount`, `InventoryItem`, `Recipe`, `AuditEntry`.

### 8.2 Identifiers and numbering
- All IDs are **UUIDv7**, generated by the originating device (ordering preserved, offline-safe).
- `display_number` (#1048) is allocated **atomically by the hub** per location per business day *(confirm Q-15: daily reset or continuous)*. Orders created while the hub is unreachable show a temporary code until allocated.
- `business_date` is derived from the location's cutoff time *(confirm Q-14; default 04:00 local)*; all reports group by it, not by calendar date.

### 8.3 Order fulfillment state machine
```
DRAFT ──submit──► ACCEPTED ──fire──► IN_PRODUCTION ──bump──► READY
  │                  │  ▲                                       │
  │                  │  └──(scheduled: activate at fire time)   ├─► PICKED_UP ─┐
  │                  │                                          ├─► SERVED ────┤ (dine-in)
  │                  │                                          └─► OUT_FOR_DELIVERY ─► DELIVERED ─┤
  └──discard         └──cancel (reason, perms) ──► CANCELLED                                       ▼
                                                                                              COMPLETED
```
- `ACCEPTED` with `scheduled_at` in the future waits; the worker fires it at `scheduled_at − prep_lead_time`.
- Q-33 owner decision (2026-11-07): scheduled paper releases once at the first staff sign-in on its shop-local calendar day. KDS waits for prep time, with no second automatic paper copy. Later edits/cancellations issue marked correction tickets. Restarting or signing in again must not duplicate the morning release.
- Revisions after `IN_PRODUCTION` create a `MODIFIED` production ticket (only the deltas).
- Q-91 owner decision (2026-11-23): the kitchen screen's bump that leaves every kitchen ticket of an order done is the `IN_PRODUCTION → READY` step, written as the cook's `OrderReady`. A recall of one of its tickets while the order is `READY` takes it back (`READY → IN_PRODUCTION`, `OrderKitchenRecalled`); after the food has left a recall changes only the ticket. Every kitchen ticket of the order must be bumped: one left unbumped (a station that prints and has no screen in front of it) leaves the order for the counter to mark Ready, as before. The order step can never fail the bump.
- `COMPLETED` requires fulfillment done **and** payment state in {`PAID`, `COMPED`} (or a manager-approved `HOUSE_ACCOUNT`).
- Q-35 owner decision (2026-11-08, implementation pending M5-T08d): a driver may report a failed stop with a reason. A manager explicitly resolves it with retry (`OUT_FOR_DELIVERY → READY`, after confirming food readiness) or cancellation (`OUT_FOR_DELIVERY → CANCELLED`). Run return requires every stop delivered or manager-resolved. Preserve successful stops and attempt history; never automatically change price, payment or refund status.

### 8.4 Payment state machine (per order)
`UNPAID → PARTIALLY_PAID → PAID`; from `PAID`/`PARTIALLY_PAID`: `PARTIALLY_REFUNDED → REFUNDED`; side states `COMPED`, `DISPUTED`.
Per-payment attempt states: `PENDING → (REQUIRES_ACTION) → AUTHORIZED → CAPTURED` | `FAILED` | `CANCELED`; `CAPTURED → REFUNDED (partial/full)`.
- Order payment state is **derived** from the sum of captured payments minus refunds vs. the current revision total. It is never set directly by a client or the AI.

### 8.5 Production state (per ticket/station)
`QUEUED → PRINTED/DISPLAYED → IN_PROGRESS → DONE (bumped)`, plus `RECALLED`. Print job: `PENDING → SENDING → PRINTED` | `FAILED (retrying)` | `ABANDONED (manager)`.

### 8.6 Domain events (append-only, `order_events` + outbox)
`OrderDrafted`, `LineAdded`, `LineChanged`, `LineVoided`, `AdjustmentApplied`, `AdjustmentRemoved`, `CustomerAttached`, `FulfillmentSet`, `OrderSubmitted`, `OrderAccepted`, `OrderFired`, `ProductionBumped`, `OrderReady`, `DriverAssigned`, `RunDeparted`, `OrderDelivered`, `PaymentStarted`, `PaymentCaptured`, `PaymentFailed`, `RefundIssued`, `TipAdjusted`, `OrderCancelled`, `OrderCompleted`, `PrintRequested`, `PrintSucceeded`, `PrintFailed`, `DrawerOpened`, `ShiftOpened`, `ShiftClosed`, `BusinessDayClosed`.
Each event: `event_id`, `order_id?`, `location_id`, `device_id`, `employee_id`, `occurred_at` (device), `recorded_at` (hub), `revision`, `payload` (Zod-typed).

---

## 9. Pricing engine specification

`packages/pricing` is the hardest logic and the most valuable asset. It is built and tested **before** the order-entry UI (M2).

### 9.1 Interface
```ts
price(input: PricingInput, menu: PublishedMenu, ctx: PricingContext): PricingResult
// PricingContext: { locationId, at: ISODateTime, channel, fulfillmentType, customerId?, couponCodes[] }
// PricingResult: { ok: true, lines[], adjustments[], subtotalCents, discountCents, feeCents,
//                  taxCents, totalCents, explanation[] }  |  { ok: false, errors: PricingError[] }
```
- **Pure and deterministic**: same input → same output. No IO.
- `explanation[]` is human-readable ("Large base $15.99", "Pepperoni (left half) $1.00", "Coupon SAVE5 −$5.00") — used by order review, the AI agent and debugging.
- Errors are structured (`code`, `path`, `message`, `suggestions[]`) so the AI can explain them to a caller: `REQUIRED_GROUP_MISSING`, `MAX_SELECTIONS_EXCEEDED`, `ITEM_UNAVAILABLE`, `INVALID_PORTION`, `COUPON_NOT_ELIGIBLE`, `COUPON_EXPIRED`, `OUT_OF_ZONE`, `BELOW_DELIVERY_MINIMUM`, `STORE_CLOSED`, ...

### 9.2 Order of operations (fixed; changes require ADR)
1. Validate structure and availability (menu version, 86'd items, store hours, channel availability).
2. Line base price = variant (size) price from the active price book (location + time rules).
3. Modifier prices per portion/action rules (§9.3), included-topping credits (§9.4).
4. Line extended = (base + modifiers) × quantity.
5. Combos/bundles applied (§9.6) — they replace component prices.
6. Line-level discounts, then order-level discounts/coupons (§9.7), per stacking rules.
7. Fees (delivery fee, service fee *(confirm Q-17)*).
8. Tax per tax category on the post-discount taxable base (§9.8).
9. Tips are **not** part of pricing; they're added at payment and never taxed.

### 9.3 Portions and actions
- Portions: `WHOLE`, `LEFT`, `RIGHT`, `Q1..Q4`, `T1..T3` behind config `portionModes` (Q-02 answered 2026-11-07: Cassidy's sells halves, thirds and quarters).
- Portion price = topping price for that size × portion factor (default: half = 0.5, rounded half-up to cent) *(confirm Q-02: Cassidy's may charge full price per half)*.
- Actions: `ADD`, `REMOVE` (0 ¢, prints), `LIGHT` (default same price as normal, configurable), `EXTRA` (default = +1 portion price), `DOUBLE` (= 2× and counts as 2 toppings for X-topping pricing *(confirm Q-04)*), `SUBSTITUTE` (swap included topping; see §9.4), `ON_SIDE`.
- Topping counting for "N-topping" pricing models (e.g., "Large 3-topping $19.99") is a configurable strategy *(confirm Q-04)*.

### 9.4 Specialty pizzas
- A specialty has a recipe of included toppings. Removing an included topping gives **no credit** by default; substituting gives a 1-for-1 swap for equal-or-lower tier toppings *(confirm Q-04)*.
- Adding beyond the recipe is charged at normal topping prices.

### 9.5 Split pizzas (halves, thirds, quarters) — ADR-0011
- A pizza line may carry `sections` (`HALVES` | `THIRDS` | `QUARTERS`, one style per pizza); each section is a specialty or custom build of the line's size. Sizes may refuse splitting (Personal).
- Policy `splitPricing`: `MAX_SECTION` (default, Cassidy's: each section priced as a whole pizza plus its own toppings at the partial price; the pizza costs the dearest section; whole toppings at full price), or the earlier `HIGHER_HALF`, `AVERAGE`, `SUM_OF_HALVES`.
- Policy `partialToppingPricing`: `FLAT_HALF` (default, Cassidy's: a topping on any section costs half the add-on) or `BY_FRACTION`.

### 9.6 Combos / specials
- `Combo` has slots (e.g., "Pizza: any Large 1-topping", "Side: Breadsticks or Wings 6pc", "Drink: 2-Liter"), each with eligible items, included modifiers, and upgrade charges (e.g., +$2 for specialty).
- Auto-suggest: the engine can report "these lines qualify for Combo X, saving $Y" (UI offers it; never auto-applies without a tap, except for configured auto-apply deals).

### 9.7 Discounts and coupons
- Types: fixed amount, percent, fixed price for item set, BOGO (cheapest free / % off), multi-item threshold, free delivery, free item.
- Rules: eligible items/categories, exclusions, channel, fulfillment type, day/time windows, min subtotal, first-order-only, max uses, expiry.
- Stacking *(confirm Q-05)*: default **one order-level coupon + any number of line-level automatic deals, no double-discounting a line**.
- Manager approval threshold for manual discounts *(confirm Q-07)*.

### 9.8 Tax
- Tax categories (prepared food, beverage, merchandise, non-taxable). Location tax rate(s) from config *(confirm Q-01)*.
- Delivery fee taxability flag per location *(confirm Q-06)*. Tips never taxed.
- Rounding: compute per-category tax on category totals, round half-up once per category per order; store the rates used on the revision.

### 9.9 Price books and time rules
- Price book per location; time rules override (e.g., Mon–Thu 11:00–14:00 lunch prices); channel overrides (web price = POS price by default).
- Menus are **published versions**; an order records `menu_version_id`. Editing a draft menu never affects open orders.

### 9.10 Golden test fixtures
- Format: `tests/pricing/fixtures/*.json` → `{ id, description, status: "placeholder"|"verified", input, context, expected: { totalCents, lines, ... } }`.
- `verified` fixtures are confirmed by the owner against SP1 or the menu. Exit criteria for M2 counts **verified** fixtures.

---

## 10. Data model

ChatGPT's 73-table logical model is the **target**. Implement only what each milestone needs. Group, tables, and milestone introduced:

| Group | Tables | Introduced |
|---|---|---|
| A. Business config | organizations, locations, terminals, devices, business_hours, location_settings | M1/M3 |
| B. Menu & pricing | menu_versions, menu_categories, menu_items, item_variants, modifier_groups, modifiers, item_modifier_rules, price_books, price_rules, combos, combo_slots, coupons, tax_categories | M2 |
| C. Customers | customers, customer_contacts, customer_addresses, customer_preferences, customer_auth_links, customer_payment_methods (provider tokens only) | M5 / M8 |
| D. Orders | orders, order_revisions, order_events, order_lines, order_line_modifiers, order_adjustments, order_status_history, order_source_events, scheduled_orders | M3 |
| E. Delivery | delivery_zones, delivery_runs, delivery_run_stops, driver_shifts, driver_assignments, driver_locations, delivery_events, driver_settlements | M5 |
| F. Payments & accounting | payments, payment_attempts, payment_allocations, refunds, tips, cash_drawers, cash_movements, shifts, business_days, gift_card_accounts, gift_card_entries, accounting_entries | M6 |
| G. Staff & labor | employees, roles, permissions, employee_roles, time_entries, schedule_shifts | M3 / M9 |
| H. Production | kitchen_stations, routing_rules, production_tickets, production_items, production_events, printers, print_jobs | M4 |
| I. Inventory | inventory_items, inventory_units, recipes, recipe_ingredients, inventory_counts, inventory_movements, supplier_prices, purchase_receipts | M9 |
| J. Reliability & integrations | outbox_events, inbox_events, sync_checkpoints, idempotency_keys, audit_logs, integration_connections, system_health_events | M1 (outbox, idempotency, audit) / M7+ |

### 10.1 Critical columns (minimum)
- **orders:** id, location_id, display_number, business_date, channel (`COUNTER|PHONE|AI_PHONE|WEB|MARKETPLACE`), fulfillment_type (`PICKUP|DELIVERY|DINE_IN|CATERING`), customer_id, fulfillment_status, payment_status, promised_at, scheduled_at, current_revision, subtotal_cents, discount_cents, fee_cents, tax_cents, total_cents, created_by, created_at, version (optimistic lock).
- **order_lines:** id, order_id, revision_added, menu_item_id, variant_id, name_snapshot, quantity, unit_price_cents, extended_cents, tax_category, station_routing_snapshot, recipe_version, kitchen_note, voided_at/by/reason.
- **order_line_modifiers:** modifier_id, name_snapshot, portion, action, quantity, price_delta_cents, print_label, sort.
- **payments / payment_attempts:** provider, provider_ref (PaymentIntent ID), idempotency_key, amount_cents, tip_cents, tender_type (`CARD_PRESENT|CARD_ONLINE|CASH|GIFT|HOUSE`), state, card_brand, last4, reader_id, fee_cents (when known), created_at, captured_at, reconciliation_ref. **Never PAN/CVV/PIN.**
- **inventory_movements:** item_id, qty_normalized, unit, reason, ref_type/ref_id, unit_cost_cents, occurred_at; reversals via compensating rows.

### 10.2 Database rules
1. Money in integer cents; DB `CHECK` constraints for non-negative where applicable.
2. Finalized revisions are immutable (enforced by trigger or app-layer + test).
3. `display_number` via a per-location-per-day sequence row with `SELECT … FOR UPDATE`.
4. No hard delete of financial rows (DB role lacks DELETE on those tables).
5. Every external write records an `idempotency_keys` row (key, request hash, response, expiry).
6. Inventory and accounting movements are written in the same transaction as their cause.
7. Migrations are forward-only in production, tested against a restored backup in CI (M10).
8. PII columns (phone, address, email) are access-controlled; retention policy in M10.
9. Sync never overwrites newer local financial state; cloud → hub is limited to config/menu/online orders.

---

## 11. API contracts

### 11.1 Conventions
- Base path `/v1`. JSON. Zod schemas in `packages/contracts` are the source of truth; OpenAPI generated into `docs/specifications/openapi.json`.
- Auth: staff session token (`Authorization: Bearer`), device token header, or integration API key (scoped: `ai-orders`, `web-orders`).
- `Idempotency-Key` header **required** on every POST that creates or changes money/orders/production.
- Errors: `{ error: { code, message, details?, path?, retryable } }`. HTTP 409 for version conflicts (client re-fetches and reapplies).
- Optimistic concurrency: writes to an order include `expectedRevision`.
- Times: ISO-8601 UTC on the wire; display in location time zone.

### 11.2 Endpoints
| Endpoint | Purpose | Milestone |
|---|---|---|
| `POST /v1/auth/pin` · `POST /v1/auth/logout` · `POST /v1/devices/register` | Staff sessions, device registration | M3 |
| `GET /v1/menu` (`?channel=`) | Published menu for location | M2 |
| `GET/POST/PATCH /v1/admin/menu/...` · `POST /v1/admin/menu/publish` | Menu editing & publishing | M2 |
| `POST /v1/orders/quote` | Validate + price a cart (no persistence) | M2/M3 |
| `POST /v1/orders` | Create order (draft or submit) | M3 |
| `GET /v1/orders/:id` · `GET /v1/orders?status=&date=` | Read | M3 |
| `POST /v1/orders/:id/revise` | Apply revision (events) | M3 |
| `POST /v1/orders/:id/submit` · `/accept` · `/cancel` | Lifecycle | M3 |
| `POST /v1/orders/:id/reprint` | Reprint with reason | M4 |
| `POST /v1/kitchen/events` · `GET /v1/kitchen/tickets?station=` | KDS bump/recall | M4 |
| `GET /v1/printers` · `POST /v1/printers/:id/test` · `GET /v1/print-jobs?status=` · `POST /v1/print-jobs/:id/retry` | Print manager | M4 |
| `GET /v1/customers/search?phone=` · `POST/PATCH /v1/customers` | CRM | M5 |
| `POST /v1/integrations/caller-id` | Incoming call event → screen pop | M5 |
| `POST /v1/delivery/quote` · `POST /v1/delivery/runs` · `POST /v1/delivery/runs/:id/depart` · `/stops/:id/complete` | Dispatch | M5 |
| `POST /v1/payments/checkouts` · `GET /v1/payments/:id` · `POST /v1/payments/:id/cancel` · `POST /v1/refunds` | Tender | M6 |
| `POST /v1/webhooks/stripe` (cloud relay → hub inbox) | Payment events | M6 |
| `POST /v1/drawers/:id/open` · `/count` · `POST /v1/shifts/open` · `/close` · `POST /v1/business-days/close` | Cash & close | M6 |
| `GET /v1/reports/daily-close` · `/sales` · `/labor` · `/product-mix` | Reports | M6/M9 |
| `GET /v1/integrations/ai/menu-schema` · `POST /v1/integrations/ai-orders` (+ `/quote`, `/:id/revise`, `/:id/cancel`) | AI agent | M7 |
| `GET /v1/health` · `GET /v1/system/status` | Health | M1 |

### 11.3 WebSocket topics
`orders.{locationId}`, `kitchen.{stationId}`, `dispatch.{locationId}`, `printers.{locationId}`, `system.{locationId}` (connectivity, alerts). Messages are Zod-typed `{ topic, type, payload, seq }`; clients resync via REST if `seq` gaps are detected.

### 11.4 AI order contract (example)
```json
{
  "location_id": "loc_main",
  "channel": "AI_PHONE",
  "external_order_id": "call_2026-11-06_1048",
  "caller": { "phone": "+18315550100", "name": "Dana" },
  "fulfillment": { "type": "PICKUP", "requested_time": "ASAP" },
  "items": [
    {
      "menu_item_id": "pizza_combination",
      "variant_id": "large",
      "quantity": 1,
      "modifiers": [
        { "modifier_id": "olives", "portion": "LEFT", "action": "REMOVE" },
        { "modifier_id": "pepperoni", "portion": "RIGHT", "action": "EXTRA" }
      ],
      "note": "well done"
    }
  ],
  "payment_intent": "PAY_AT_PICKUP"
}
```
- The AI **never sends prices**. The response returns `order_id`, `display_number`, `revision`, itemized `explanation`, totals, `promised_at`, and `next_actions`.
- Invalid input returns structured `PricingError`s with `suggestions` (e.g., `"Did you mean: Large Combination?"`) for the agent to read back.
- Orders with low agent confidence or unresolved ambiguity are created as `NEEDS_REVIEW` and are **not** fired until a staff member accepts them (M7).

---

## 12. Hardware and devices

### 12.1 Printers (ADR-0006)
- **Star TSP100 caution:** some TSP100 models/configs (e.g., TSP100IIIW) only accept **Star Graphic (raster)** data; others support Star Line Mode or ESC/POS emulation only through the Windows driver. M0-T05 MUST identify each printer's exact model, interface (USB/LAN/Wi-Fi), firmware and emulation before M4.
- `packages/printing` renders a **ticket document model** (lines, styles, emphasis, cut) and then encodes it per **printer profile**:
  - `escpos` (Epson-compatible raw text over TCP 9100)
  - `star-line` / `starprnt` (Star command sets over TCP 9100)
  - `star-graphic` (render the ticket to a 1-bit bitmap at printer width, send raster commands)
  - `windows-spooler` fallback (for USB-only printers: hub sends RAW to the Windows print queue)
- The `escpos-printer` skill's layout and ticket-content rules apply to **all** profiles; its byte table applies to `escpos`.

### 12.2 Payment terminals
- The shop keeps its standalone Echelon terminals. The POS records Cash/Credit and does not
  control those terminals or collect card details (ADR-0014).
- Stripe smart-reader integration is preserved as disabled historical work, not a hardware
  purchase or go-live requirement. Any future processor change requires the provider/hardware
  evidence and applicable human gates; the PaymentProvider boundary supports replacement.

### 12.3 Cash drawers
- Kicked through the receipt printer's drawer port (`ESC p` or Star equivalent per profile). Kick only for a payment recorded at that register (cash; a card slip too, as on SP-1, unless switched off) or a logged "No Sale". Each terminal names the printer its drawer hangs on; a request is sent within seconds or never (M6-T11, PAYMENTS_SPEC "The register").

### 12.4 Caller ID *(confirm Q-12)*
- Option A: phone lines already route through Twilio (AI agent) → Twilio webhook → cloud → hub `caller-id` event.
- Option B: USB/Ethernet caller-ID box (e.g., Whozz Calling) → `services/hardware` adapter.
- Screen-pop on the POS: matched customer, last order, "Repeat last order" button.

### 12.5 Hub hardware (recommended)
Windows 11 mini-PC, 16 GB RAM, NVMe SSD, wired Ethernet, UPS with USB shutdown signaling; a **spare** hub (or cold-standby image) on site.

### 12.6 Terminals and KDS
Existing Windows terminals in Chrome/Edge kiosk mode; KDS on wall-mounted screens (any browser device); optional bump bars (USB keyboard emulation → keyboard shortcuts).

---

## 13. UI / UX specification

### 13.1 Principles
1. **Speed over discoverability.** Optimize for trained staff on a Friday rush. Benchmark every core flow against SP1 (tap count and seconds).
2. **One screen for the order.** Three panels: categories (left), builder (center), ticket (right, always visible). No modal stacks for common actions.
3. **Touch targets ≥ 56 px**, 8 px gaps, high contrast, readable at arm's length, works with greasy fingers (no hover-only affordances, no tiny close buttons).
4. **Always show system state:** hub/internet/printer/reader status in the header; queued counts.
5. **Errors are actionable:** say what failed and what to do ("Kitchen printer offline — ticket queued. Reroute to Counter printer?").
6. **Keyboard-capable:** every core action has a shortcut for bump bars and power users.
7. **Undo over confirm** for non-financial edits; confirm (or manager PIN) for financial or irreversible actions.

### 13.2 Screens
| Screen | Must do | Pri | Milestone |
|---|---|---|---|
| Login / time clock | PIN pad, clock in/out, role, shift selection, break | P0 | M3 (clock M9) |
| Order type | Delivery / Pickup / Dine-in / Future; one tap | P0 | M3 |
| Customer lookup | Phone-first search, caller-ID pop, addresses, history, notes, repeat order | P0 | M5 |
| Main order entry | 3-panel layout, category grid, item grid, active ticket, live totals | P0 | M3 |
| Pizza builder | Size, crust, sauce, cheese, topping matrix with WHOLE/LEFT/RIGHT, light/extra/no, specialty halves, cut/bake | P0 | M3 |
| Combo builder | Guided slot filling, upgrades, "you qualify for" prompts | P0 | M3 |
| Order review | Full breakdown with explanation, notes, promised time, edit any line | P0 | M3 |
| Payment | Record Cash/Credit, quick bills/change, restored split by item/even/amount, approved tip recording; hosted online payments isolated from card data | P0 | M6/M8 |
| Kitchen display | Station queues, timers, color aging, bump/recall, all-day counts, MODIFIED flags | P0 | M4 |
| Print manager | Printer map, status, test print, failed jobs, retry/reroute, reprint with reason | P0 | M4 |
| Dispatch | Ready orders, driver roster, map/zone view, group into run, depart/return, late warnings | P0 | M5 |
| Driver cash-out | Bank, collected cash, approved tips and settlement; company vehicles/fuel per Q-18 | P0 | M5 |
| Shift / daily close | Immutable reviewed Cash/Credit/Online totals, readiness and exceptions; physical drawer-count policy remains Q-40 | P0 | M6 |
| Admin menu editor | Items, sizes, modifier groups, prices, combos, coupons, 86, publish | P0 | M2 |
| Manager console | Voids, refunds, overrides, reprints, exception queue, audit search | P0 | M6 |
| Settings / devices | Terminals, printers, routing rules, readers, tax, hours, zones | P0 | M4–M6 |
| AI order review queue | NEEDS_REVIEW orders, transcript excerpt, accept/edit/reject | P0 | M7 |
| Online storefront | Mobile menu, builder, cart, checkout, order status | P1 | M8 |
| Driver app | Assigned runs, map links, complete stop, collect cash | P1 | M5+ |
| Reports dashboard | Sales, product mix, discounts, labor %, food cost | P1 | M6/M9 |
| ProfitPlus export | Sales/usage export to the existing inventory system | P1 | M9-T06; no replacement inventory manager |
| Loyalty / points | Approved earning/redemption rules and ledger | M8-T10 | Restored; pricing-policy gate remains |
| Gift cards | Ledger, balances | Excluded | Owner removal Q-55/Q-59 |
| Scheduling | Shifts, forecast | P2 | M9 (basic) |
| Multi-store console | Templates, overrides, cross-store reports | Excluded | M12 owner removal |

### 13.3 Main order-entry layout
```
┌ CASSIDY'S POS ─ Ticket #1048 ─ DELIVERY ─ Dana (831) 555-0100 ─ [● Hub][● Net][● Print][● Reader] ┐
├──────────────┬───────────────────────────────────────────────┬──────────────────────────────────┤
│ CATEGORIES   │  BUILD PIZZA                                  │  ACTIVE TICKET                   │
│ ▸ Pizza      │  Size:  [S] [M] [■L] [XL]                     │  1× Lg Combination      $22.99   │
│   Specialty  │  Crust: [■Original] [Thin] [Deep]             │     LEFT: NO OLIVES              │
│   Wings      │  ───────────────────────────────────────────  │     RIGHT: XTRA PEPPERONI +1.00  │
│   Salads     │  Topping        [WHOLE] [LEFT] [RIGHT]  [±]    │  1× Breadsticks          $6.49   │
│   Sides      │  Pepperoni        ■                  [x2]     │  ─────────────────────────────── │
│   Drinks     │  Mushrooms               ■                     │  Subtotal              $30.48   │
│   Specials   │  Onions           NO                           │  Delivery fee           $3.00   │
│              │  ...                                           │  Tax                    $2.xx   │
│ [Repeat last]│  [Half & Half: pick specialty per side]        │  TOTAL                 $xx.xx   │
│ [Search ⌕]   │                    [ Add to order ]            │  [Review]  [Send]  [Pay]         │
└──────────────┴───────────────────────────────────────────────┴──────────────────────────────────┘
```
Totals shown are always from `/orders/quote` (debounced) — never computed in the browser.

### 13.4 Interaction requirements
- Tapping a topping cycles WHOLE → LEFT → RIGHT → off (configurable), long-press opens light/extra/double/side.
- Quantity: tap line → +/−; "Duplicate line"; "Repeat last order" for known customers.
- Keyboard: `F1–F8` categories, digits for quantity, `Enter` add, `Ctrl+S` send, `Ctrl+P` pay, `Esc` back.
- Offline/degraded states have designed screens, not raw errors.
- Performance budgets in §15.3 apply to UI interactions.

---

## 14. Security, privacy and compliance

> Compliance items are flagged for the owner's accountant/attorney. Fable implements controls and configurability; it does not give legal advice.

### 14.1 Payments / PCI
- No card-entry fields or card data in our code. Standalone Echelon terminals handle shop
  cards; the approved online provider hosts payment pages/fields. Its documentation and
  the owner's processor/compliance review determine the operational requirements (Q-57).
- Phone-order payment is recorded Cash/Credit. Restored M7-T07 pay-by-link requires confirmed
  provider capability and the phone/online flow decision; it does not reactivate Stripe links.
- Provider secrets stay only on the server that needs them, scoped and separated by environment.
  Never read, print or commit sandbox keys. Existing Stripe integration stays off.
- Payment work follows existing approved scope and H-PAY; restoring the roadmap authorizes no
  live payment activation or new provider configuration by itself.

### 14.2 Staff security
- PIN login bound to registered devices; sessions expire on inactivity (configurable, default 2 min on shared terminals).
- Role-based permissions (`CASHIER`, `COOK`, `DRIVER`, `MANAGER`, `OWNER`) with granular permission keys; manager override = second PIN, logged with reason.
- Audit log for: voids, refunds, discounts, price overrides, no-sale, reprints, menu publishes, permission changes, cash variances.

### 14.3 Customer data
- Minimal collection (name, phone, addresses, notes, email for online). Encrypted at rest on cloud; hub disk encrypted (BitLocker).
- Retention policy and deletion-on-request workflow (M10). Treat as if CCPA-style rights apply *(confirm applicability with accountant)*.
- Marketing consent stored separately; no SMS/email marketing without opt-in (TCPA/CAN-SPAM).

### 14.4 California-specific items to confirm (if Cassidy's is in CA — Q-01)
- **Tips:** tips belong to employees; California Labor Code §351 is generally read to bar deducting card-processing fees from tips. Default: pay card tips in full. *(confirm Q-10)*
- **Driver vehicles:** Q-18 confirms company trucks, shop-paid fuel and insurance, and paid employee drivers. No personal-vehicle mileage reimbursement is part of the current settlement policy; any change requires an owner decision.
- **Fees and pricing display:** California's "junk fee" rules (SB 478 and the restaurant follow-up SB 1524) affect how service/delivery fees and surcharges must be shown. *(confirm Q-17)*
- **Sales tax:** local district rate and delivery-charge taxability. *(confirm Q-01, Q-06)*
- **Labor:** meal/rest break tracking and overtime rules in the time clock (M9). *(confirm Q-25)*

### 14.5 Platform security
- Hub not exposed to the internet; outbound-only sync; HTTPS on LAN; OS auto-updates scheduled outside service hours.
- Dependency audit in CI; secrets never committed (pre-commit secret scan).
- Threat model and security review in M10 (`THREAT_MODEL.md`, `SECURITY_REVIEW.md`).

---

## 15. Quality: testing, performance and definition of done

### 15.1 Test strategy (see `pos-testing` skill)
| Layer | Tooling | Covers |
|---|---|---|
| Unit | Vitest | pricing, domain state machines, ticket layout, money utils, validators |
| Golden | Vitest + JSON fixtures | pricing fixtures (≥200 by M2 exit, verified subset grows) |
| Contract | Zod + generated OpenAPI diff check | API stability, AI payload |
| Integration | Vitest + real Postgres (docker/testcontainers) + fakes | API, events, outbox, printing via FakePrinter, payments via Stripe sandbox/simulated reader |
| E2E | Playwright | full order flows on POS/KDS/admin |
| Reliability | scripted fault injection | outages, restarts, duplicates (§15.4) |
| Performance | k6 or custom Node load + rush simulator | §15.3 targets |

### 15.2 Definition of done (every task)
- [ ] Acceptance criteria in the task row are met and demonstrated by tests.
- [ ] `pnpm lint && pnpm typecheck && pnpm test` pass locally.
- [ ] Contracts/ADRs/specs updated if behavior or interfaces changed.
- [ ] No new `TODO` without a task ID or `Q-xx`.
- [ ] `docs/PROGRESS.md` updated (task checked, session log entry).
- [ ] One focused commit (or small series) referencing the task ID.

### 15.3 Performance and reliability targets (measured on real hub hardware)
| Metric | Target |
|---|---|
| Menu navigation (local) | p95 < 150 ms |
| Quote (`/orders/quote`) | p95 < 100 ms |
| Order create/submit | p95 < 500 ms |
| Cross-terminal update | p95 < 300 ms |
| Ticket print dispatch | < 2 s normal |
| Local availability | 99.95% (excl. planned maintenance) |
| Lost committed orders / duplicate finalized orders / duplicate charges | **0 / 0 / 0** |
| Backup RPO / service recovery RTO | ≤ 5 min / ≤ 15 min |
| Concurrent terminals in simulation | ≥ 12 |
| Peak load test | ≥ 5× observed Friday peak *(Q-20)* |

### 15.4 Non-negotiable scenarios (every release)
Simultaneous orders from many terminals · two employees editing one ticket · half-and-half with substitutions · discount/combo/tax order of operations · printer unplugged mid-print · internet loss during rush · hub restart during submit · card captured but response lost · duplicate webhooks · refund after production started · driver with grouped run · shift close with short/over cash · overnight business-day rollover and DST changes · DB restore then reconciliation · Friday-rush simulation (150 orders/60 min, 3 terminals, 10-min internet cut).

---

## 16. Fable work protocol (the build loop)

### 16.1 The loop (one task at a time)
1. **Orient** — read `PROGRESS.md`; confirm the current milestone and the next unchecked task whose prerequisites are done. Tasks inside a milestone are ordered; follow the order unless a task says it can run in parallel.
2. **Plan** — restate the task's acceptance criteria; list files you'll touch; check the relevant skill(s). If the task is larger than ~1 focused session or touches more than one bounded area (e.g., schema + payments + UI), **split it** into sub-tasks (`M3-T04a`, `M3-T04b`) and record the split in PROGRESS.
3. **Test first** — write failing tests that encode the acceptance criteria (mandatory for pricing, money, state machines, idempotency).
4. **Implement** — smallest change that passes; respect §7.1 boundaries.
5. **Verify** — run `pnpm lint && pnpm typecheck && pnpm test` (and the relevant E2E/reliability suite). For UI tasks, run the app and check the screen in a browser at terminal resolution.
6. **Self-review** — read your diff as a reviewer: money math, error paths, idempotency, logging of PII, boundary violations. Use the `code-review` skill on larger diffs.
7. **Document** — update contracts/specs/ADRs as needed; write the PROGRESS session log.
8. **Commit** — `M3-T04: pizza builder portion toggles` + body with what/why/tests. One task per commit or small series.
9. **Next** — continue to the next task if the session has room; otherwise stop with a clean PROGRESS note.

### 16.2 Session log format (append to `PROGRESS.md`)
```
### 2026-11-07 · Session 12 · M2
- Done: M2-T04 (portions), M2-T05 (actions)
- Tests: 61 pricing tests, 48 golden fixtures (12 verified)
- Decisions: none / ADR-0010 (...)
- Questions raised: Q-26 (...)
- Next: M2-T06 specialty substitution credit
- Notes for next session: fixture builder lives in packages/testing/src/menu.ts
```

### 16.3 Human gates (STOP and ask the owner)
| Gate | When |
|---|---|
| H-SCOPE | Any change to this blueprint's scope, milestone order, or principles |
| H-PAY | Merging changes to `packages/payments`, refund logic, or Stripe configuration; switching any key to live |
| H-DATA | Destructive migrations, importing real customer data, deleting data |
| H-MONEY-POLICY | Any default that would ship as Cassidy's real pricing/tax/tip policy without a `Q-xx` answer |
| H-PROD | Installing on the shop hub, cutover, or anything touching live operations |
| H-SPEND | New paid service, hardware purchase, or recurring cost |
| H-MILESTONE | Closing a milestone. **Owner opted out of sign-offs on 2026-11-07**: the lead self-reviews (with `pos-reviewer`), writes the acceptance report, records the decision in PROGRESS and continues. |

When blocked by a gate or unknown: log it in `OPEN_QUESTIONS.md`, mark the task `blocked (Q-xx)` in PROGRESS, and **move to the next unblocked task**. Don't stall and don't guess.

### 16.4 Never do
- Never compute authoritative prices or totals in a client.
- Never add a card-data field, log card data, or put Stripe keys in client code.
- Never mark an order paid from UI state; derive it from committed hub Cash/Credit records or verified provider captures, minus recorded reversals/refunds.
- Never skip, weaken or delete a failing test to make a task pass; fix the code or log a defect.
- Never fire-and-forget a print, sync or webhook.
- Never edit an applied migration; add a new one.
- Never ship a `placeholder` fixture or policy as real.
- Never run against live Stripe or the shop's production hub without H-PAY/H-PROD approval.

### 16.5 Parallel work (helper agents)
**Full rules, the milestone-by-milestone parallel map and the task card are in `docs/DELEGATION_PLAYBOOK.md`.** Summary:
- Fable is the only integrator. Helpers (`pos-worker`, `pos-reviewer`, `pos-researcher` in `.claude/agents/`; for Codex, `pos_worker`, `pos_reviewer`, `pos_researcher` in `.codex/agents/`) do one narrow task each, in parallel, and report back. They **never commit, push, merge, or hand off to each other**.
- Parallelize only across **bounded areas with frozen contracts** (e.g., KDS UI vs. print encoder once `contracts` for production tickets are committed).
- One owner per directory per wave. `packages/contracts`, migrations, dependency files and project docs are **serial**: Fable only.
- Code workers run in their own git worktree and leave changes uncommitted. Fable verifies there are no commits and only owned paths changed, applies the diff, runs the full suite, and commits. Integrations go one at a time.

### 16.6 Context hygiene
- Read the blueprint section, not the whole file, once oriented.
- Keep long research or logs out of the main context (subagents for broad searches).
- Prefer adding a short note to PROGRESS over relying on memory.

### 16.7 Milestone close ritual
1. Run the full suite + the milestone's demo script.
2. Write `docs/milestones/Mx-acceptance.md` ([§21.3](#213-milestone-acceptance-report-template)) with evidence (test counts, timings, screenshots).
3. List known limitations and carry-forward defects.
4. Self-review the report (lead + `pos-reviewer`), record "M? closed" in PROGRESS and continue. The owner asked not to be consulted on milestone sign-offs (2026-11-07); they still gate H-PAY, H-PROD, H-SPEND, H-DATA, H-MONEY-POLICY and H-SCOPE.

---

## 17. Milestones M0–M12 with tasks

**Release groups:** Prototype = M0–M3 · Operational beta = M4–M6 · Full single-shop platform = M7–M11; M12 is excluded.
**Checkpoints:** A after M5 (operational POS, no live cards) · B after M9 (full single-location feature set) · Go-live after M11.

Each task row: **ID · Task · Done when (acceptance)**. Owner inputs and prerequisites are listed per milestone.

**Current scope and sequence (2026-11-10, owner, Q-59).** The owner reinstated all work
postponed until after production. Those timing deferrals are superseded; completed work stays
complete. A prerequisite or human gate is a blocker to resolve, not a reason to silently move a
task after go-live. PROGRESS records implementation status; this blueprint defines scope/order.

**Payment architecture remains ADR-0014:** Echelon standalone terminals charge in-person cards;
the POS records Cash/Credit. Online payments use the approved provider's hosted page/fields,
behind PaymentProvider. Stripe reader code remains switched off. No card data enters our code.
Q-57 supplies Echelon capabilities/test access; Q-58 gates hosting/spending. Restoring tasks does
not authorize live payments, the live shop, purchases, destructive imports or pricing policy.

**Support step S0 (2026-11-16, owner's go-ahead, Q-86 item 1).** Outside the milestone
table: a record of what goes wrong on the shop's screens and on the hub. Every hub screen
reports crashes, uncaught errors and freezes and checks in every 30 seconds; the hub cleans
each text and keeps one incident per distinct problem; the monitor gains hub-hang, blocked
database request and quiet-screen checks and its alerts become incidents; managers and the
owner see them on a back-office Support tab; `pnpm hub:diagnose` writes a cleaned evidence
file that stays on the hub. S0 has no AI, sends nothing off the hub and cannot act on the
shop. Steps S1 to S5 of `docs/specifications/SUPPORT_AGENTS.md` are plan only and each waits
for the owner (Q-86). Tasks `S0-T01…T09` are in PROGRESS.

| Order | Work block | Prerequisites / completion rule |
|---|---|---|
| 1 | Finish active M6: T06c recorded refunds, T07 split checks/tenders, T08 approved tip recording, T11 counted-register policy if approved, T12 remaining staff breakdowns, T13 reconciliation, T15 review | T11 and T12a/b/c are shipped; retain their tests. Q-10/Q-40 and provider/bookkeeper evidence still gate dependent parts. |
| 2 | Revisit unfinished M0–M5 tasks and restored M3-T17–T19 / M5-T13 | Preserve completed core milestones. Real pricing, printers, imports and provider selections retain their gates. |
| 3 | Finish M7 integration, pay-by-link capability/design and transcript/privacy work | T07 provider execution depends on M8-T05/Q-57; T12 XML retirement must follow successful M11 cutover. |
| 4 | M8 storefront/order flows and cloud/payment dependencies | Local T03/T06 and guest checkout can precede hosting. T01/T02 then hosted T05 enable M6-T04d relay, M6-T02c saved-method capability and M7-T07 delivery. Finish accounts, status and availability. |
| 5 | Restored M8-T09–T12 features; finish M9 planning/reporting/export gaps | Provider/customer-consent gates for campaigns/marketplaces; M9-T09a precedes T11 scheduling suggestions. |
| 6 | M10 hardening, acceptance, backups and installer/go-live review | Re-run acceptance for all restored features; resolve critical defects and owner gates. Completed hardening is retained and extended for new scope. |
| 7 | M11 shadow operation, pilot, controlled cutover, four-week reconciliation; then M7-T12 retire XML | H-PROD/H-PAY/H-DATA remain explicit. The legacy path stays available until cutover is proven. |

Work each block in dependency order. At a blocked task, record the missing decision/evidence
and advance to the next unblocked task in this sequence. Do not restart completed tasks or ask
for milestone sign-off; milestone close remains an engineering self-review.

**No restricted tasks or milestones (2026-11-10, owner, Q-60):** "There is no more restricted
tasks or milestones, I want the full POS built." The table above is now the recommended order,
not a fence: any open task in M0–M11 may be built when it is the most useful unblocked work,
including M8 before the rest of M6. A task that needs something from outside (Echelon's
documents Q-57, hosting Q-58, the shop's printers Q-08, a provider account, real prices) is
built up to that boundary against a simulator or fixture and marked "built, waits for <Q-xx>",
never left unstarted for that reason. What the instruction cannot change: no card data in
our code, no live keys or real money, nothing installed on the shop hub, no spending, and no
real customer data imported or deleted without the owner doing or approving that step
(§16.3). The owner removals listed below stay removed until he names one.

**Explicit removals remain removed, rather than postponed:** M0-T04/T07/T08, M11 training videos,
M12/commercial SaaS, replacing ProfitPlus inventory (M9-T01–T05), and the switched-off Stripe
reader extensions. Gift cards, paid-outs and miscellaneous charges were explicitly unused
(Q-55), not a post-live backlog. M0-T05/T06 requirements remain folded into M11-T01/T07.
The original feature deferrals now have task IDs and acceptance criteria in §18.

---

### M0 — Discovery kit and reference capture
**Objective:** Capture exactly how Cassidy's works today so the build matches reality.
**Runs in parallel with M1/M2** — Fable builds the kit and importers; the owner supplies the data.
**Owner inputs:** menu, prices, SP1 screenshots/walkthrough, hardware photos/labels, sample receipts and tickets, end-of-day reports, answers to Q-01…Q-25.

| ID | Task | Done when |
|---|---|---|
| M0-T01 | Write `docs/discovery/OWNER_QUESTIONNAIRE.md` from `OPEN_QUESTIONS.md`, in plain language, grouped by topic | Owner can answer it without technical help |
| M0-T02 | `docs/discovery/CURRENT_WORKFLOWS.md` template: one section per workflow (counter pickup, phone delivery, returning customer, dine-in, future order, coupon, void, refund, driver run, shift close, end of day) with steps, taps, screenshots | Template ready; filled sections marked by owner |
| M0-T03 | `docs/specifications/MENU_PRICING_SPEC.md` template + **menu spreadsheet template** (CSV: categories, items, sizes, prices, modifier groups, topping prices by size, specialty recipes, combos, coupons) | Owner can fill CSV; schema documented |
| M0-T04 | Menu CSV → fixture importer in `packages/database/seed` with validation report | Importing the sample CSV produces a valid `PublishedMenu`; errors list row/column |
| M0-T05 | `docs/discovery/HARDWARE_INVENTORY.md`: terminals (model/OS), printers (exact model, interface, emulation, IP), cash drawers, network diagram, readers, phone system | Every printer has model + interface + emulation confirmed (unblocks M4) |
| M0-T06 | `docs/discovery/DATA_MIGRATION_PLAN.md`: what SP1 can export (customers, addresses, order history, gift balances), formats, sample files | Sample export obtained or marked unavailable (Q-11) |
| M0-T07 | Capture 30+ real ticket examples (photos of SP1 kitchen tickets and receipts) into `docs/discovery/tickets/` | Covers halves, removals, combos, coupons, delivery |
| M0-T08 | `docs/discovery/POS_REQUIREMENTS.md`: consolidated requirements with IDs (`R-xxx`) mapped to tasks | Every parity-checklist item maps to ≥1 requirement and task |

**Exit:** Every order type is described with its effect on pricing, tickets, routing and settlement. All Q-xx have an answer or an explicit default the owner accepted.

---

### M1 — Repository, platform and foundations
**Objective:** A reproducible, tested, well-bounded codebase.
**Prerequisites:** none.

| ID | Task | Done when |
|---|---|---|
| M1-T01 | Init git (with `.gitignore` incl. `.agent-drafts/`, `.env*`), pnpm workspace, Turborepo, TS strict base config, Prettier, ESLint | `pnpm install && pnpm build` succeeds on a clean clone |
| M1-T02 | Write ADR-0001…0009 files from §6.2; ADR template | Files exist in `docs/decisions/` |
| M1-T03 | Create package/app skeletons from §7 with README stubs and one passing test each | `pnpm test` runs all workspaces |
| M1-T04 | Dev Postgres via `infra/local/docker-compose.yml` (+ Windows-native install notes); Kysely + migration runner; first migration (locations, devices, audit_logs, idempotency_keys, outbox_events) | `pnpm db:migrate` / `db:reset` work; migration test passes |
| M1-T05 | Enforce dependency boundaries (§7.1) via eslint rules (e.g., `eslint-plugin-boundaries`) | Importing Stripe or `pg` from `packages/pricing` fails lint |
| M1-T06 | `packages/domain` money utils: `Cents` branded type, add/sub/multiply-by-qty, percent with half-up rounding, allocate (split) with remainder rules, format | 100% branch coverage; property tests for allocate sums |
| M1-T07 | Clock and ID injection (`Clock`, `IdGen` UUIDv7) + test fakes in `packages/testing` | Domain code has no direct `Date.now()`/`crypto.randomUUID()` (lint rule) |
| M1-T08 | Fastify app skeleton: config loading (zod-validated env), pino logging with PII redaction, `/v1/health`, error format (§11.1), request IDs | Health test passes; error format snapshot |
| M1-T09 | Idempotency middleware backed by `idempotency_keys` | Same key + same body returns stored response; same key + different body → 422 |
| M1-T10 | Outbox + worker skeleton (durable job table, retry with backoff, dead-letter) | Job survives process restart and runs exactly once (test) |
| M1-T11 | WebSocket hub with typed topics + seq numbers; client lib with resync | Two test clients receive ordered messages; gap triggers resync |
| M1-T12 | CI (GitHub Actions or local script): lint, typecheck, unit, integration with Postgres service | Green pipeline on main |
| M1-T13 | Secret handling: `.env.example`, secret scanning pre-commit hook, `.gitignore` | Committing a fake `sk_` key is blocked |
| M1-T14 | Backup/restore proof of concept (pg_dump schedule + restore script) | Restore into fresh DB passes a row-count check |
| M1-T15 | `docs/runbooks/dev-setup.md` | A fresh Windows machine reaches green tests by following it |

**Exit:** A new machine installs, migrates, tests and starts the API reproducibly; boundaries enforced.

---

### M2 — Menu, pricing engine and menu admin
**Objective:** A complete, deterministic pizza pricing engine, proven by fixtures, before order UI.
**Prerequisites:** M1-T03…T07. Uses placeholder menu until M0-T04 delivers the real one.

| ID | Task | Done when |
|---|---|---|
| M2-T01 | Menu schema in `contracts` + migrations (group B) + `PublishedMenu` model with versioning | Draft vs published versions; publishing is atomic; tests |
| M2-T02 | Placeholder Cassidy's-like menu fixture (pizzas S/M/L/XL, 20 toppings, 6 specialties, wings, sides, drinks, 3 combos, 5 coupons) labeled `placeholder` | Fixture loads; used by all pricing tests |
| M2-T03 | Engine core: validation pipeline, base variant pricing, quantity, structured errors, explanation lines | Tests for each error code |
| M2-T04 | Portions WHOLE/LEFT/RIGHT (+ optional quarters/thirds via config) with portion factor policy (Q-02) | Fixtures for each portion mode and both policies |
| M2-T05 | Actions ADD/REMOVE/LIGHT/EXTRA/DOUBLE/ON_SIDE with configurable pricing; topping counting strategy (Q-04) | Fixtures incl. "double counts as 2" both ways |
| M2-T06 | Specialty recipes: included toppings, removal (no credit default), substitution credit tiers | Fixtures incl. substitute higher-tier topping charges difference |
| M2-T07 | Half-and-half with policy HIGHER_HALF/AVERAGE/SUM_OF_HALVES (Q-03) | Fixtures for specialty/custom combinations |
| M2-T08 | Combos with slots, eligibility, upgrades; qualification suggestions | Fixtures; suggestion API returns savings |
| M2-T09 | Discounts/coupons engine with eligibility, exclusions, stacking policy (Q-05), BOGO, thresholds | Fixtures incl. stacking conflicts and ordering |
| M2-T10 | Price books + time/channel rules; store hours & availability (86) | Fixtures at boundaries (13:59 vs 14:00, DST day) |
| M2-T11 | Fees (delivery fee placeholder) and tax categories, per-category rounding, delivery-fee taxability flag (Q-06) | Fixtures; tax never applied to tips |
| M2-T12 | Golden-fixture runner + fixture authoring helper + report (counts by status) | `pnpm test:pricing` prints verified/placeholder counts |
| M2-T13 | Grow to **≥200 fixtures** covering every rule and interaction | Coverage report shows every rule hit |
| M2-T14 | Property-based tests (fast-check): totals = sum of parts, non-negative, determinism, order-independence of modifier input | Pass 10k runs |
| M2-T15 | `GET /v1/menu` and `POST /v1/orders/quote` endpoints | Contract tests; p95 quote < 100 ms with placeholder menu |
| M2-T16 | Admin menu editor (apps/admin): categories, items, sizes, modifier groups, topping price grid by size, specialties, combos, coupons, 86 toggles, publish with diff preview | E2E: create item → publish → appears in `/v1/menu` |
| M2-T17 | Import real menu via M0-T04 importer; owner verifies fixtures against SP1 | ≥ 50 fixtures marked `verified` *(owner input)* |
| M2-T18 | `docs/specifications/MENU_PRICING_SPEC.md` finalized (policies + chosen Q answers) | Spec matches engine config |

**Exit:** ≥200 fixtures pass (all rules), ≥50 owner-verified; quote endpoint live; admin can publish a menu.

---

### M3 — First complete order-taking vertical slice
**Objective:** Staff create, revise and submit orders on two terminals that stay in sync.
**Prerequisites:** M2-T01…T11, M2-T15.

| ID | Task | Done when |
|---|---|---|
| M3-T01 | Order schema (group D) + event store + projections; optimistic concurrency | Integration tests for revise/conflict (409) |
| M3-T02 | Staff: employees/roles/permissions tables, PIN auth, device registration, session expiry | Wrong PIN lockout; permissions enforced in API tests |
| M3-T03 | Order lifecycle service enforcing §8.3 transitions | Illegal transitions rejected; table-driven tests |
| M3-T04 | Display-number allocation per location/business day; business-date calc (Q-14, Q-15) | Concurrency test: 12 parallel creates → no dupes; rollover at cutoff |
| M3-T05 | `packages/ui` touch kit: buttons, grids, PIN pad, numpad, toasts, status header, modal sheet | Storybook-like gallery page; meets 56 px target |
| M3-T06 | POS shell: login, order type, header status lights (hub/net/print/reader), navigation | E2E login → order type |
| M3-T07 | Main order entry 3-panel screen with category/item grids and live ticket from `/quote` | E2E add items → totals match engine |
| M3-T08 | Pizza builder (size/crust/sauce/cheese/topping matrix with portions/actions/half-and-half specialty) | E2E builds 10 fixture pizzas, totals equal fixtures |
| M3-T09 | Combo builder + "qualifies for combo" prompt | E2E combo flow |
| M3-T10 | Order review: line edit, notes, promised time (simple quote rules for now), void line (permission) | E2E edit + void |
| M3-T11 | Submit/accept, revise after submit (creates revision), cancel with reason | API + E2E |
| M3-T12 | Real-time sync: order list + open order updates across terminals via WS | 2-browser E2E: p95 < 300 ms on localhost |
| M3-T13 | Terminal outbox (IndexedDB) for hub-unreachable submits + "not sent" banner + replay | Kill hub mid-session → restart → orders arrive once |
| M3-T14 | Open orders board (filters: type, status, time) | E2E |
| M3-T15 | Keyboard shortcuts (§13.4) | Shortcut tests |
| M3-T16 | Demo script `docs/milestones/M3-demo.md` | Owner can run demo on two machines |
| M3-T17 | Removed by the owner 2026-11-10 (Q-62). Was: extended catering beyond basic future orders | Specify quantities/lead times and workflow; reuse hub pricing and scheduling; test revisions, printing and fulfillment. Deposits/fees require owner pricing/payment policy. |
| M3-T18 | Postponed by the owner (Q-66, 2026-11-11), not for go-live. Was: Restored: Kiosk self-ordering | Untrusted-device permissions, accessible ordering and exact hub pricing tested; hosted payment only after approval; hardware/spending gated. |
| M3-T19 | Removed by the owner 2026-11-10 (Q-62). Was: table-side ordering | Staff/device permissions, table assignment, simultaneous edits and kitchen routing verified; no card-entry fields; physical devices gated. |

**Exit:** Two terminals create, view, revise and retrieve orders simultaneously with no lost changes, wrong totals or duplicates. **First meaningful working POS.**

---

### M4 — Kitchen printing, KDS and production
**Objective:** Orders physically reach the kitchen reliably.
**Prerequisites:** M3-T01…T11; **M0-T05 (printer models)** for real hardware tasks; Q-16 (stations and routing) answered or defaulted.

| ID | Task | Done when |
|---|---|---|
| M4-T01 | Production schema (group H): stations, routing rules (item/category → station), printers, print_jobs | Migration + tests |
| M4-T02 | Ticket document model + layout rules from `escpos-printer` skill (halves, removals inverted, MODIFIED tickets, no prices on kitchen) | Snapshot tests of decoded text for 15 ticket cases |
| M4-T03 | Encoders: `escpos`, `star-line/starprnt`, `star-graphic` raster (bitmap render) | Byte snapshots per profile; raster renders legibly at 576 dots |
| M4-T04 | Print spooler service (`services/hardware`): durable queue, TCP 9100 sender, Windows spooler RAW fallback, status polling, retry/backoff, idempotent job IDs | FakePrinter tests: disconnect/reconnect → printed exactly once |
| M4-T05 | Real-printer bring-up for each Cassidy's printer model (H-PROD not required; test bench) | Test print + full ticket verified on each model |
| M4-T06 | Routing: order fire → production tickets per station; reroute to backup printer | Multi-station order test |
| M4-T07 | Customer receipt template (prices, tax, payments, tip line, order number, promised time) | Snapshot tests |
| M4-T08 | Print manager UI: printers, status, test print, failed jobs, retry/reroute, reprint with reason (audit) | E2E |
| M4-T09 | KDS app: station queues, aging colors, bump/recall, MODIFIED flags, all-day counts, bump-bar keys | E2E with two stations |
| M4-T10 | Scheduled orders: fire at `scheduled_at − lead time`; future-order board | Fake-clock tests |
| M4-T11 | Promised-time v1: base prep time by type + load factor from open tickets (configurable) | Unit tests; shown on ticket and screen |
| M4-T12 | Printer/paper alerts on POS header and Print manager | Fault-injection test |

**Exit:** Multi-item orders route to all stations; reprints audited; no silent omissions under printer disconnect tests; KDS works alongside or instead of paper.

---

### M5 — Customer CRM, delivery and dispatch
**Objective:** Full delivery/carryout workflow.
**Prerequisites:** M3, M4-T06. Q-06, Q-12, Q-18 answered or defaulted.

| ID | Task | Done when |
|---|---|---|
| M5-T01 | Customers schema (group C, minus auth/payment): phones, multiple addresses, notes, flags (e.g., "no delivery", "VIP") | Tests incl. phone normalization (E.164) |
| M5-T02 | Phone-first lookup UI with instant search; create/edit customer inline | E2E: < 3 taps to attach returning customer |
| M5-T03 | Address validation/geocoding adapter (provider TBD, cached locally; works offline with last-known coords) | Offline fallback test |
| M5-T04 | Order history + "repeat last order" (re-priced on current menu, with diff shown) | E2E |
| M5-T05 | Delivery zones (polygon or radius), fees, minimums, out-of-zone handling, delivery quote | Engine fixtures for zone fees; out-of-zone error |
| M5-T06 | Caller-ID integration (Twilio webhook relay and/or USB box adapter) → screen pop | Simulated call pops matching customer |
| M5-T07 | Driver shifts: clock-in as driver, bank amount, availability roster | Tests |
| M5-T08 | Dispatch board: ready orders, drivers, group 2–3 stops, depart/return, late warnings, map/zone view | E2E; same order can't be in two active runs (DB constraint) |
| M5-T09 | Driver web app (minimal P1): my run, stops, navigate link, mark delivered, cash collected | E2E on mobile viewport |
| M5-T10 | Driver settlement: cash collected vs owed, tips, per-delivery/mileage reimbursement (Q-18), shortages | Simulated shift balances to the cent |
| M5-T11 | SP1 customer import (from M0-T06 export) with dedupe and dry-run report (H-DATA) | Dry-run report reviewed by owner |
| M5-T12 | Delivery simulation tests (full shift with 3 drivers) | Pass; no duplicate assignments |
| M5-T13 | Restored: Route optimization suggestions | Compare candidate grouping/routes with deterministic fixtures; dispatcher explicitly accepts; preserve existing run/assignment safety and offline fallback; map provider Q-34. |

**Checkpoint A:** Order entry → kitchen → delivery works end to end without live cards. Still a dev system.

---

### M6 — Payments, cash handling and financial integrity
**Objective:** Every tender, tip, refund and close reconciles.
**Prerequisites:** M3, M5-T10 and the shared money ledger. Existing approvals cover recorded tenders and local/test implementation; Q-57 gates new hosted-provider capability. The retained Stripe sandbox is historical regression infrastructure, not a requirement to activate Stripe. Human gate **H-PAY** still applies to new provider configuration and live payments; do not repeat approvals already granted.

Q-36 approved2026-11-08: extract the common cash/payment ledger prerequisite into
M5-T10b/T09b, complete driver settlement, then reuse that ledger in M6. Owner
approved the reviewed foundation and continued cash-settlement implementation and
commits; do not request repeat payment approvals within that scope. This does not
authorize live Stripe/shop operations or unrelated payment-provider work.

| ID | Task | Done when |
|---|---|---|
| M6-T01 | `docs/specifications/PAYMENTS_SPEC.md` + `ACCOUNTING_LEDGER_SPEC.md` (states, flows, ledger accounts, reconciliation) | Owner reviewed |
| M6-T02 | PaymentProvider createCheckout/status/capture/cancel/refund/reconcile + FakeProvider; restored hosted saved-method capability in T02c | Contract suite against Fake; provider-specific code remains isolated |
| M6-T02c | Hosted saved-method capability and consent design, then provider-token-only implementation if supported (Q-57); no raw card data | Document supported/unsupported capability; test authorization, token isolation, revocation and retries; provider activation H-PAY |
| M6-T03 | Completed historical `StripeTerminalProvider` (server-driven); disabled by ADR-0014. Retain idempotency, cancellation and status regression coverage | Existing sandbox/simulated-reader evidence retained; no activation required |
| M6-T04 | Durable authenticated provider events to hub inbox; polling fallback; restored cloud relay T04d after M8-T01/T02 | Duplicate, lost-response, replay and ordering tests |
| M6-T04d | Provider-neutral cloud webhook relay for approved online gateway; queued while hub unavailable | Authenticated inbox, exact dedupe and replay verified; Q-57/Q-58 before external activation |
| M6-T05 | Completed historical Stripe payment UI: status, waiting, cancel, decline and retry; disabled by ADR-0014. Current counter UI is M6-T06 | Existing simulated-reader evidence retained; current Cash/Credit UI verified separately |
| M6-T06 | Record how an order was paid: **Cash** (quick bills, change due, drawer kick, no rounding) or **Credit** (charged on the shop's Echelon terminal, ADR-0014); delivery orders carry the same choice and driver settlement totals both | Tests |
| M6-T07 | Restored split tender/check by item, even or amount, with integer-cent allocation and partial-paid refund rules; Echelon shop charges remain external | Allocation property tests, manager/refund audit and exact replay; no double payment |
| M6-T08 | Tips: ~~on-reader tipping config~~ (not needed, ADR-0014); a card tip entered on the Echelon terminal recorded on the order for the driver's settlement, if the owner wants it (Q-10); tips by employee | Tests |
| M6-T09 | Refunds (full/partial) and voids with manager PIN; refund after production | Tests + audit entries |
| M6-T10 | Manager console: overrides, exception queue (conflicting payments, unresolved attempts), audit search | E2E |
| M6-T11 | Register: drawer kick on a cash payment, logged "No sale" (Q-55). Float, cash drops and a blind count per drawer only if the owner asks (Q-40); paid-outs not used (Q-55) | Tests |
| M6-T12 | Daily close (Z): sales, discounts, voids, refunds, tax, tips by staff, tenders (**Cash, Credit, Online**: the Credit total is what the Echelon batch report should show), order counts, average ticket; locks business day | Report equals sum of orders/payments (test) |
| M6-T13 | Restored processor settlement reconciliation: recorded Credit/Online, refunds, fees and deposits versus approved Echelon/bookkeeper evidence | Hand-computed fixtures reconcile; unmatched items explicit; actual format/sample Q-57/Q-21, no invented fee policy |
| M6-T14 | Not planned: gift cards explicitly unused (Q-55); retain schema isolation, no stored-value implementation | Only reopen if owner changes the explicit removal |
| M6-T15 | PCI scope note + security controls checklist | Reviewed (H-PAY) |

**Exit:** Every recorded/simulated sale, approved tip, refund, void and split payment reconciles across POS, ledger and processor evidence, including retries and lost responses. No card data. Existing Stripe tests remain regression coverage while integration stays off. **No live activation until M10 + H-PAY.**

---

### M7 — AI phone ordering integration
**Objective:** The existing Claude phone agent becomes a native order source.
**Prerequisites:** M2-T15, M3, M5-T01/T05; cloud relay (ADR-0008) or LAN-reachable endpoint decision. Q-12 answered.

| ID | Task | Done when |
|---|---|---|
| M7-T01 | Machine-readable menu schema endpoint (names, aliases, sizes, modifiers, portions, constraints, availability) | Agent can fetch and cache it |
| M7-T02 | Alias/synonym table ("pep", "pepperoni", "roni") managed in admin | Lookup tests |
| M7-T03 | `/ai-orders/quote`, create, revise, cancel with API-key scope and idempotency on `external_order_id` | Contract tests; retries don't duplicate |
| M7-T04 | Structured clarification errors with suggestions | Error catalog tests |
| M7-T05 | `NEEDS_REVIEW` status + AI review queue UI | Low-confidence orders never auto-fire |
| M7-T06 | Customer matching by caller phone (only attach on match rules) | Tests |
| M7-T07 | Restored hosted pay-by-link for phone orders, subject to Echelon capability and phone/online boundary decision (Q-56/Q-57); opt-in delivery | Fake/approved sandbox verifies one payment, cancellation/expiry/retry and consent; no Stripe reactivation |
| M7-T08 | Store-offline/closed responses (hub heartbeat, hours) | Agent receives clear status |
| M7-T09 | Agent adapter in the phone-agent repo (tool definitions calling these APIs) — coordinated with that codebase | Agent places orders in staging |
| M7-T10 | Test-call harness: ≥100 scripted scenarios (common, complex halves, coupons, changes mid-call, ambiguous, out-of-zone) | ≥ 95% correct structured tickets; 0 silent wrong finalizations |
| M7-T11 | Transcript storage with PII redaction + discrepancy dashboard | Tests |
| M7-T12 | Retire SP1 XML path (after M11 cutover) | Documented |

**Exit:** Test calls produce correct tickets for common and complex orders; ambiguous requests never silently finalize. Supervised live testing before unattended use.

---

### M8 — Online ordering and customer accounts
**On the path to go-live (owner, 2026-11-10, Q-56).** The shop has no online ordering today; cassidyspizza.com is a site without it.
**Objective:** Customers order directly from Cassidy's site.
**Prerequisites:** ADR-0008 cloud (Q-58 hosting and budget, H-SPEND), M5. Echelon online payment documents (Q-57) for T05.
**Order of work:** T03 and T06 first (storefront, pricing by the hub's engine, pickup/delivery, hours), then T01/T02/T08 (the hosted service and its sync with the hub) on this PC, T05 when Echelon's documents arrive, T04 accounts and T07 messages last. Guest checkout with "pay at pickup / pay the driver" must work without T05.

| ID | Task | Done when |
|---|---|---|
| M8-T01 | Cloud API + DB baseline (infra/cloud), menu publish from hub → cloud | Published menu appears in cloud |
| M8-T02 | Hub ↔ cloud sync service (outbox up, online orders down), heartbeat, auto-pause online ordering on hub silence | Fault test: hub offline → ordering paused within 60 s |
| M8-T03 | Storefront (mobile-first): menu, pizza builder (shared components), cart, quote via engine | E2E |
| M8-T04 | Guest checkout + customer accounts (managed identity), saved addresses, order history, reorder | E2E |
| M8-T05 | Online card payment through **Echelon's gateway** on its hosted page or fields (no card data on our systems), behind `PaymentProvider`; payment confirmation exactly once; refunds as Echelon allows (Q-57) | Gateway test account E2E; exactly-once order creation |
| M8-T06 | Pickup/delivery selection, zone check, scheduled orders, store hours | Tests |
| M8-T07 | Order status page + SMS/email confirmations (opt-in rules) | Tests |
| M8-T08 | Online menu availability sync (86 at store → hidden online) | Test |
| M8-T09 | Restored: Native consumer app | Define supported platforms then reuse authenticated ordering APIs; test cart/reconnect/status/privacy and hosted payments; app-store accounts/fees need approval. |
| M8-T10 | Restored: Loyalty/points campaigns | Specify owner-approved earning/redemption rules, then test immutable balances, refunds/replay and consent; no invented discount policy. |
| M8-T11 | Restored: DoorDash/Uber Eats marketplace integrations | Verify provider access and contracts, then isolated adapters, item mapping, dedupe and unavailable-store handling; no external activation/spend without approval. |
| M8-T12 | Restored: Marketing automation | Explicit channel consent, suppression/unsubscribe, retention and queued delivery tested; use fakes until provider/spending/messaging approval. |

**Exit:** An online order is priced by the same engine, paid in sandbox, recorded once and routed to the kitchen once.

---

### M9 — Inventory, recipe costing, labor and reporting
**Objective:** Connect sales to food cost (ProfitPlus) and labor.
**Prerequisites:** M6. Q-13, Q-25.

| ID | Task | Done when |
|---|---|---|
| M9-T01 | Inventory schema (group I), units and conversions (lb, oz, case, each) | Conversion tests incl. pound-priced cheese |
| M9-T02 | Recipes per item/size/modifier portion (half topping = half quantity) | Usage tests |
| M9-T03 | Sales → theoretical usage movements (transactional with order completion) | Reconciles to hand-computed cases |
| M9-T04 | Physical counts, receipts, vendor prices, waste entries | Tests |
| M9-T05 | Variance (ideal vs actual) and food-cost % reports | Report tests |
| M9-T06 | ProfitPlus connector (format per Q-13: file export/import or API) | Round-trip test with sample data |
| M9-T07 | Product mix, discount, hourly sales, channel reports; CSV export | Tests |
| M9-T08 | Time clock: clock in/out, breaks, edits with manager approval, overtime flags (CA rules per Q-25) | Tests |
| M9-T09 | Labor % and historical time views (built); restored advance shift planning T09a | Keep existing report tests; planned shifts separate from actual clock records |
| M9-T09a | Restored: Advance staff shift planning | Manager drafts/publishes planned shifts, availability/conflicts and edits audited; planned time never becomes payroll time; Q-44 supplies rules. |
| M9-T10 | Accounting export (QuickBooks or CSV journal per Q-21) | Sample import verified |
| M9-T11 | Restored: AI labor scheduling suggestions | After T09a: configurable constraints and explainable suggestions tested; manager approves every published schedule; wage/availability policy remains owner-controlled. |

**Checkpoint B:** Full single-location feature set. Still needs M10 hardening before replacing SP1.

---

### M10 — Reliability, security and production hardening
**Objective:** Prove the system survives real failures.

| ID | Task | Done when |
|---|---|---|
| M10-T01 | `THREAT_MODEL.md` + fixes | Reviewed |
| M10-T02 | Security review: auth, permissions, API keys, dependency audit, secret scan, pen-test of role escalation | `SECURITY_REVIEW.md`, no open criticals |
| M10-T03 | Hub installer (service, Postgres, migrations, certs), upgrade + rollback scripts | Upgrade/rollback on test hub without data loss |
| M10-T04 | Backups: 5-min local WAL/incremental + nightly encrypted cloud copy; restore drill | Restore RTO ≤ 15 min measured |
| M10-T05 | Fault-injection suite: internet loss, hub restart mid-submit, printer pull, Stripe timeout, duplicate webhooks, clock/DST | All §15.4 scenarios automated and green |
| M10-T06 | Load test at ≥5× peak with 12 terminals + Friday-rush simulation | `LOAD_TEST_REPORT.md` meets §15.3 |
| M10-T07 | Monitoring & alerting (hub health, queue depth, print failures, sync lag, disk, backups) → owner phone | Alert test fires |
| M10-T08 | Privacy: retention policy, customer data export/delete workflow | Tests |
| M10-T09 | Runbooks: hub failure, printer failure, internet outage, payment exceptions, end-of-day issues, restore | `OPERATIONS_RUNBOOK.md`, `DISASTER_RECOVERY.md` |
| M10-T10 | `GO_LIVE_CHECKLIST.md` for standalone Echelon, approved hosted online payments, restored scope and rollback | Engineering self-review complete; actual payment activation and shop deployment separately gated H-PAY/H-PROD |

**Exit:** Survives simulated outages, failures and restarts with zero unexplained lost or duplicated committed transactions.

---

### M11 — Shadow operation and controlled pilot
**Objective:** Validate on real shifts without risking the business. All tasks are **H-PROD**.

| ID | Task | Done when |
|---|---|---|
| M11-T01 | Install on shop hub + terminals alongside SP1 (SP1 remains system of record) | Installed; rollback tested |
| M11-T02 | Replay sanitized historical orders; compare totals/tax with SP1 | Differences explained or fixed |
| M11-T03 | Speed benchmark: same orders on SP1 vs new POS (median seconds, taps) | New POS ≤ SP1 median |
| M11-T04 | Shadow shifts (double entry on slow shifts), defect triage | Defect backlog with severities |
| M11-T05 | Training materials: quick cards and the manager guide (docs/runbooks); no videos (scope review 2026-11-10) | Staff trained |
| M11-T06 | Limited pilot (e.g., weekday lunch, pickup only) with live payments (H-PAY) | Reconciled shifts |
| M11-T07 | Cutover plan + rollback plan; SP1 data freeze/import | Owner approved |
| M11-T08 | Full cutover; daily reconciliation reports for 4 weeks | Success criteria §1.4 met |

**Exit:** Consecutive shifts reconcile, routing correct, speed acceptable, no open critical defects → SP1 retired.

---

### M12 — Multi-location and commercial readiness
**Not planned (scope review 2026-11-10).** Cassidy's is one shop and the POS is not for sale. The
hub already scopes data by location; a second shop would start a new review.
**Objective:** Second location and optional productization.

| ID | Task | Done when |
|---|---|---|
| M12-T01 | Location provisioning (hub image, Stripe location/readers, config) | Second test location provisioned |
| M12-T02 | Central menu templates + per-location price overrides | Tests |
| M12-T03 | Cross-location reporting and permissions | Tests |
| M12-T04 | Tenant/location isolation tests (data and payments) | No cross-location leakage |
| M12-T05 | Remote update orchestration with staged rollout and rollback | Rollout test |
| M12-T06 | Commercial readiness assessment (licensing, support, onboarding) | Document |

**Exit:** A second isolated location runs; updates deploy and roll back without losing transactions.

---

## 18. Restored features and explicit exclusions

Owner instruction Q-59 reinstates the former post-live backlog into §17. No new milestone
approval is needed merely to plan/test these restored features. Concrete business policy,
provider access, purchases and production actions still follow the existing human gates.

| Formerly postponed work | Canonical task |
|---|---|
| Saved online payment methods | M6-T02c |
| Cloud payment-event relay | M6-T04d (after M8 cloud foundations) |
| Split checks/tenders and partial-paid refunds | M6-T07 |
| Processor settlement reconciliation | M6-T13 |
| Hosted payment links for phone orders | M7-T07 |
| Redacted AI transcripts/discrepancy review | M7-T11 |
| Extended catering, kiosk, table-side ordering | M3-T17, T18, T19 |
| Route optimization with human-approved dispatch | M5-T13 |
| Native app, loyalty, marketplaces, marketing | M8-T09, T10, T11, T12 |
| Advance shift planning and AI scheduling suggestions | M9-T09a, T11 |

Explicit exclusions retained: standalone-terminal replacement/Stripe reader extensions,
ProfitPlus inventory replacement, M12/multi-location commercialization and multi-tenant SaaS
billing, unused gift cards/paid-outs/misc charges, the removed M0 artifacts and training videos.
These were owner removals, not timing deferrals. Reopening them needs a new scope decision.
M7-T12 retirement of the legacy XML path remains after proven M11 cutover for rollback safety.

---

## 19. Risk register
| # | Risk | Impact | Mitigation |
|---|---|---|---|
| R1 | Real menu/pricing rules differ from placeholders | Wrong charges | Owner-verified fixtures (M2-T17); H-MONEY-POLICY gate |
| R2 | Star TSP100 models can't take raw text commands | Printing delay | M0-T05 early; raster encoder (M4-T03); spooler fallback |
| R3 | Internet outage blocks cards | Lost card sales | Clear offline policy (Q-09), cash flow continues, banner |
| R4 | Hub hardware failure | Store down | Spare hub image, 5-min backups, 15-min restore runbook |
| R5 | Double charge on retries | Customer harm | Idempotency + lookup-before-retry; tests in M6/M10 |
| R6 | Staff resist new UI | Slow adoption | SP1-parity speed benchmark, training, keyboard shortcuts |
| R7 | AI agent misorders | Wrong food, refunds | NEEDS_REVIEW, 100+ scenario harness, supervised rollout |
| R8 | Compliance (CA tips, fees, tax) | Fines | Configurable policies; accountant review (§14.4) |
| R9 | Scope creep | Never ships | §17 sequence and §18 explicit boundaries; H-SCOPE gate |
| R10 | Single developer (AI) context loss | Rework | PROGRESS log, ADRs, tests as spec |
| R11 | SP1 data not exportable | Lost customer history | M0-T06 early; manual top-customer entry fallback |
| R12 | Stripe API changes | Breakage | Pin API version (stripe-best-practices), contract tests |

---

## 20. Glossary
**Hub** — the shop's local server. **Terminal** — a POS screen. **KDS** — kitchen display system. **86** — mark an item unavailable. **Fire** — send to kitchen for production. **Bump** — mark done on KDS. **Run** — one driver trip with 1+ deliveries. **Bank** — cash a driver starts with. **Z report** — end-of-day close report. **Business date** — the trading day, which can extend past midnight. **Revision** — an immutable version of an order. **Outbox** — durable queue of events to send elsewhere. **Fixture** — test case with expected output. **Placeholder** — fake data standing in for unknown real data. **Server-driven (Stripe)** — the hub tells Stripe to push a payment to a reader.

---

## 21. Templates

### 21.1 ADR template (`docs/decisions/ADR-NNNN-title.md`)
```
# ADR-NNNN: <title>
Status: Proposed | Accepted | Superseded by ADR-XXXX
Date: YYYY-MM-DD
Context: <forces, constraints>
Decision: <what we chose>
Alternatives: <options and why not>
Consequences: <good, bad, follow-ups (task IDs)>
```

### 21.2 Task card template (for subagents / parallel work)
```
Task: M?-T?? <title>
Goal / acceptance: <copied from blueprint row + any detail>
Read first: BLUEPRINT §x, skill <name>, files <paths>
Owns (may edit): <paths>      Must not touch: <paths>
Contracts it relies on: <schema names / versions>
Done when: tests <names> pass; pnpm lint/typecheck/test green
Report back: summary, files changed, tests added, open questions
```

### 21.3 Milestone acceptance report template (`docs/milestones/Mx-acceptance.md`)
```
# Mx Acceptance Report — <date>
Exit criteria: <copied> → Met / Not met (evidence)
Tasks completed: <IDs>   Deferred/split: <IDs + reason>
Tests: unit N, integration N, e2e N, golden N (verified N), reliability N — all green
Performance: <measured vs target>
Demo: <script path, screenshots>
Known limitations: <list>
Open questions affecting next milestone: <Q-xx>
Owner sign-off (H-MILESTONE): ____
```

### 21.4 Golden pricing fixture example
```json
{
  "id": "PZ-HALF-017",
  "description": "Large half Combination / half custom pepperoni, extra cheese whole",
  "status": "placeholder",
  "context": { "channel": "COUNTER", "fulfillmentType": "PICKUP", "at": "2026-11-07T19:00:00-08:00" },
  "input": { "items": [ { "menuItemId": "pizza_custom", "variantId": "large", "quantity": 1,
    "halves": { "LEFT": { "specialtyId": "combination" }, "RIGHT": { "toppings": [ { "modifierId": "pepperoni", "action": "ADD" } ] } },
    "modifiers": [ { "modifierId": "cheese", "portion": "WHOLE", "action": "EXTRA" } ] } ] },
  "expected": { "subtotalCents": 2449, "taxCents": 0, "totalCents": 2449, "policy": { "halfAndHalfPricing": "HIGHER_HALF" } }
}
```
*(Illustrative numbers. Tax is 0 because placeholder fixtures run with tax disabled until Q-01 is answered.)*
