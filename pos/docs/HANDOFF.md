# Handoff: Cassidy's Pizza POS — where the build stands and how to continue

**Updated:** 2026-11-08 (Codex continuing Fable's work).
**For:** the next lead engineer (human or model) continuing from the blueprint with
access to this folder. Everything here is also in the repo; this page is the map.

**Latest continuation:** delivery cash and settlement shipped3769498; M5 available
software is self-reviewed in milestones/M5-acceptance.md. Shared ledger, collection,
manager hand-in and captured-tip payout, immutable settlement and recovery passed
the full gate and real-hub Edge22:59:09UTC. Dev migrations through0815 applied;
normal loc_main hub restored after the synthetic run. Resume M6 remaining specs
from PROGRESS. Earlier paragraphs saying cash awaits Q-18/H-PAY are historical;
Q-18/Q-35/Q-36 are answered. Actual provider/shop activation remains gated.

**Latest owner answers, 2026-11-08:** Q-18/Q-35 are now answered. $20 bank,
cash tips retained, manager-confirmed card-tip cash payout and cash/receipt handoff;
company trucks, fuel and insurance (drivers added to policy), so no normal mileage
reimbursement. Failed stops may be reported by drivers, resolved only by manager
retry/cancel, and must be resolved before run closure. T08d now implements this
approved exception flow (backend fe0a209, paper correction07618f3, UI/live verified;
see milestones/M5-T08d-verification.md). DRIVER_SETTLEMENT.md records the chosen cash design.
Earlier checkpoint references below to unanswered Q-18/Q-35 are historical;
payment implementation still follows H-PAY review. PROGRESS is authoritative.

**Resumed:** T08d UI shipped b559bdb. Owner approved Q-36: commit T10a and build
the shared money ledger before completing settlement, continuing implementation
and commits without repeated scope/payment approvals for this work. See PROGRESS
for exact state. T10a payments22/type/lint and independent review passed. No live
shop, actual Stripe/provider operation, spending or real-data action is implied.
Normal hub loc_main restored, migration0808 applied; stale-hub check before live work.

**Resumed by the owner, 2026-11-08.** M5-T02 is complete: attachment/isolation
c456e67, UI100b1ad, live acceptance/runner bbbe92f. Reuse the committed Playwright
runner with installed Edge; no Firefox restoration is needed. T03a geocoding/cache
foundation shipped aeef520; T03b actual provider waits for Q-34. T04a history/repeat
preview shipped a046c1c after exact-timestamp pagination regression/review. T04b1
confirmation and atomic terminal recovery shipped9f8f4f7. T04b2 UI/live verification
shipped6d63369; T05 delivery software shipped5ec19d5 (foundation9a32a72, preview16aa4ba,
unpriceable drafts aeb4752, authoritative integration f3936b6). T06 caller-ID software
shipped c7e0ed2/c3cddc9; real phone adapter remains Q-12. T07 driver shifts shipped
983e0d9/25ec3b7 with live lost-reply recovery. T08 grouped dispatch foundation shipped
5d9bc49/d30c013; API29ae129, board4316573 and mobile driver4f34652 live-verified.
T12 three-driver simulation shipped b588c6b. Available M5 operational scope is
self-reviewed in milestones/M5-acceptance.md; cash collection/settlement remain
H-PAY/Q-18 and block the M6 prerequisite. Owner-requested optional Ollama workflow
shipped e50db00; see runbooks/local-model-helper.md. PROGRESS has the exact state.
Docker Postgres and normal hub loc_main are running, with POS5173/driver5177.
Inventory and stop stale hubs before the next realtime check.
Customer/geocode/history/caller/driver/dispatch migrations through2026110808 are applied to cassidys_dev. Only synthetic
DEV fixtures; no real import.

---

## 1. Read these first, in this order

1. `CLAUDE.md` — the one-page contract: non-negotiables, human gates, where things are.
2. `docs/PROGRESS.md` — **the source of truth for state**: milestone checklist, "Current task",
   and the session log (newest first). Update it every session.
3. `docs/FABLE_PROMPT.md` — the role and the build loop (orient → plan → test first →
   implement → verify → self-review → document → commit → record).
4. `docs/BLUEPRINT.md` — what to build and why; milestones M0–M12 with task ids
   (`M3-T15`). Read only the sections the task needs.
5. `docs/OPEN_QUESTIONS.md` — owner decisions (`Q-xx`) and tooling notes (`T-xx`).
   Unknown? Log it, use the configurable default, move on.
6. `docs/decisions/ADR-*.md` — architecture decisions; ADR-0004 (one pricing engine on the
   hub), ADR-0005 (event-sourced orders) and ADR-0011 (split-pizza pricing) shape most code.
7. `.claude/skills/*/SKILL.md` — domain rules (pizza domain, local-first, PCI/Stripe,
   printing, testing). Load the one the task touches.
8. `docs/DELEGATION_PLAYBOOK.md` — how helper agents are used (file-scoped cards, lead
   integrates and commits). Field notes in §6a/§6b are hard-won.

Owner's documents: `docs/discovery/CASSIDYS_MENU_AND_PRICING.md` (the real menu; the
engine and fixtures are built from it) and `docs/CassidysPOSDebugReview` (an untracked
reliability/debugging playbook the owner says is **for the hardening phase at the end,
M10/M11** — do not act on it before then).

## 2. Where the build stands (2026-11-07)

- **M0** discovery kit: done except owner inputs. **M1** platform: done. **M2** menu,
  pricing engine, admin editor: done (134 owner-verified pricing fixtures; menu status stays
  `placeholder` until the owner confirms the TO CONFIRM items, Q-26…Q-31).
- **M3 closed by self-review:** T15 keyboard audit (138f768), T16 demo (b717530),
  acceptance (3efa1b7). T09 combos deferred Q-32; Ctrl+P M6; promised time M4-T11.
- **M4-T01 done** (9b824a0): seven production tables, scoped references, durable jobs,
  dedupe/reprint constraints, append-only production events. Additive migration
  2026110701_production applied locally. No printers configured or contacted.
- **M4-T02–T04 and T06 done:** layouts 21e5e60, encoders b6877f4, TCP queue 26d07f6,
  Windows RAW/status worker e90b565, atomic routing and audited backup reroute 245e02a.
  Latest gate: 60 database, 68 API, 34 hardware, 27 printing and 139 POS tests;
  18/18 boundaries. Physical model compatibility/status remains Q-08/T05.
- Owner approved three local skill adaptations and wording corrections, rejected
  bundle cleanup, and build resumption. Canonical bodies are in `.agents/skills/`,
  with thin Fable entry points; existing project rules remain authoritative.
- **T07/T08 shipped:** receipts 4f44353; print manager efe0c30/1e23310, verified with
  the live hub and loopback fake printer. **T09a backend cb711f1** adds station queues
  and audited bump/recall. T09b display shipped 651128a with a two-station live check. T10 scheduling shipped d5bbd6d; exact checkpoint in PROGRESS.
  T11 estimates shipped 8dbd1df; T12 printer alerts fcf384d. M4 software self-review
  is in docs/milestones/M4-acceptance.md; T05 physical validation remains blocked.
  Latest full gate: 67 database, 92 API, 154 POS, 20 KDS, 40 hardware, 42 printing
  tests; 18/18 boundaries and four tooling tests.
  POS test sign-in synchronization fixed in 4f1d649; assertions unchanged.
- Pricing report: 492 fixtures (134 verified), 79/79 rules. See M3 acceptance for
  evidence and limitations. All code commits use the full ship gate.
- Hub, loopback bench and POS/KDS Vite stopped at the owner's pause. Inventory before
  restarting. The pre-existing DebugReview remains untouched/untracked.

### What works end to end today

Pair a terminal (`pnpm hub:pair` prints a code) → PIN sign-in → order type → three-panel
order entry → pizza builder (sizes, crust, sauce, cheese, halves/thirds/quarters,
toppings, live hub price) → live ticket with free ranch → Send (submit + fire) → open
orders board on every terminal (realtime + 30 s poll) → lifecycle steps from the board →
edit or cancel a sent order with a manager PIN → the hub down: keep ordering, queue,
replay in order when it is back (`docs/runbooks/hub-failure.md`).

Customer lookup/create/edit and immutable order attachment now work, including
offline queued attachment changes and durable profile-save retries. History and
current-price repeat review also work, including lost confirmation replies/reload.
Delivery eligibility, caller simulator, driver shifts, grouped dispatch and a
hub-connected mobile driver screen now work with synthetic data. Cash collection
and settlement remain M5-T09b/T10/H-PAY; payments in M6, AI phone M7, online M8.

## 3. How to work here (the rules that bit us)

- **Hub is the only pricer.** Terminals render the hub's snapshot; offline they show "—" and
  no totals. Never compute money in a client. Integer cents only.
- **Events, not edits.** The POS sends `OrderEditEvent`s to `POST /v1/orders/:id/revise`
  with `expectedRevision`; 409 means reload. Lifecycle steps are `POST …/fulfillment`.
- **Idempotency-Key on every POST** that changes state; the terminal outbox replays with
  the original key, so a lost answer is never applied twice.
- **No card data anywhere in this code.** Stripe Terminal only (M6, behind H-PAY).
- **Tests first; never weaken a failing test.** Fake hubs in `apps/pos/test/fake-hub.ts`
  and `apps/admin/test/fake-hub.ts` behave like Fastify (an empty JSON body with a JSON
  content-type is a 400).
- **Human gates** (BLUEPRINT §16.3): payments H-PAY, destructive data H-DATA, real pricing
  policy H-MONEY-POLICY, live shop H-PROD, spending H-SPEND, scope H-SCOPE. Milestone close
  is a self-review: the owner opted out of sign-offs ("review it yourself, then continue").
- **Commits:** one per task through `node scripts/ship.mjs --message <file> --paths <paths>`
  (runs the full gate: `pnpm check` + format check; `--skip-check` only for docs-only
  commits). Stage by path, never `git add -A`. End every message with
  `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>` (keep that line even if another
  model continues; it records who wrote the earlier work — add your own line above it).
- **Secret scanner** (pre-commit) blocks token-like strings; fake test tokens need
  `// secret-scan: allow` on the line.
- **Owner communication** is through `docs/OPEN_QUESTIONS.md` and the session log; the owner
  is not an engineer and reads plain language.

## 4. Tooling that saves time

| Need | Command |
|---|---|
| Fast inner loop for one or more packages | `node scripts/dev/check-pkg.mjs app-pos app-api --no-format [--only typecheck\|lint\|test]` (short names → `@cassidys/<name>`; logs in `logs/`) |
| Realtime preflight (Windows dev checkout only) | `node scripts/dev/hub-processes.mjs` inventories only this workspace's hub processes; add `--stop` to stop those exact processes before launching one clean hub. Leaves Vite and other projects alone. |
| Full gate + commit | `node scripts/ship.mjs --message <file> [--paths …] [--skip-check]` |
| Database | `pnpm db:migrate` (run after every pull that adds a migration; the hub warns at boot but never applies), `pnpm db:seed` (dev staff + real menu + a pairing code), `pnpm db:status`, `pnpm db:reset` (dev only) |
| Pairing code on demand | `pnpm hub:pair` |
| Dev servers | `.claude/launch.json`: `api` (4000), `pos` (5173), `admin` (5174), `ui-gallery` (5175). Or `pnpm --filter @cassidys/app-api dev`, `pnpm --filter @cassidys/app-pos dev` |
| Dev PINs (dev database only) | owner 1234, cashier 2345 — placeholders, never production |
| Edit scripts | long multi-file edits as `.mjs` files run with node (shell heredocs with backticks break in Git Bash); run prettier before exact-string edits |

Live-check gotchas: the staff session locks after 120 s idle (act in batches); the dev
proxy turns a dead hub into 502 (the queue behaves the same as with a real connection
refusal); **before any realtime test kill stale hub processes** — a leftover
`pnpm start` from an earlier day silently stole outbox events (T-03).

## 5. Next steps, in order (from PROGRESS "Current task")

1. **Build resumed by owner after skill approval.** Approved adaptations are committed;
   preserve existing project instructions as authoritative.
2. **M5 operational checkpoint; next settlement dependency:** T04 pagination/repeat,
   T05 eligibility, T06 caller software, T07 shifts, T08 dispatch, T09a mobile app and
   T12 simulation are complete. Read milestones/M5-acceptance.md. T09b/T10 require
   Q-18/H-PAY; M6 explicitly depends on T10. Do not invent cash or reimbursement
   policy or silently reorder milestones. Q-35 failed-delivery exceptions need the
   owner's transition choice. Real phone Q-12, geocoder Q-34, areas/fees Q-06 and
   actual export/import M0-T06/H-DATA remain gated. Reuse tests/e2e smoke:customers,
   smoke:dispatch and smoke:driver; the latter two use the isolated synthetic
   dispatch manifest and KDS-only routing. Restore normal hub location afterward.
   Migrations through2026110807 applied. Owner's Q-33 morning-paper decisions remain
   settled; reuse committed benches rather than regenerating tools.
3. **M4-T05** waits for Q-08 hardware inventory. T06 routing is implemented but no
   addresses or actual routing were seeded (Q-16). Read database/hardware READMEs for
   UNKNOWN outcomes, status opt-in and Windows helper setup. TCP cannot prove
   exactly-once physical paper output.
4. Carry the backlog: T-03 single-instance outbox pump (M10), Tile shortcut prop and
   StatusHeader wrapping, ADR-0008 cloud provider before M7. DebugReview remains M10.

Browser note: the in-app Chromium browser works against host-accessible Vite bound
to 127.0.0.1 (pnpm --filter @cassidys/app-pos dev --host 127.0.0.1). Sandboxed
Vite appeared listening but was unreachable from the host browser. No Firefox restore
is needed. Use localhost and 127.0.0.1 as separate terminal origins, pair each, keep
the 120-second idle lock in mind. After an offline reload, sign back in when the hub
returns; queued commands persist. Full setup is in docs/milestones/M3-demo.md.

## 6. Open with the owner (no engineering action needed until answered)

Q-01 tax rounding (per category vs per order; accountant), Q-05 discount conditions, Q-06
delivery zones and fees, Q-07 manager thresholds, Q-08 hardware, Q-26…Q-30 menu TO CONFIRM
items (prices for slices, drinks, sides, hours, sandwiches, beer and wine, free-ranch counts),
Q-31 a topping on both halves (1.55 + 1.55 vs 3.10), Q-32 combos and deals.

## 7. Map of the code

- `packages/contracts` zod schemas shared by everything (menu, cart, quote, order events,
  staff, ws). `packages/domain` pure rules: order reducer, lifecycle table, money, staff
  roles, business date. `packages/pricing` the engine (ADR-0004). `packages/database`
  Kysely + migrations, order/menu/staff stores, outbox queue. `packages/realtime` the ws
  client. `packages/ui` touch kit. `packages/testing` fakes, fixtures, `cassidysMenu()`.
- `apps/api` Fastify hub: `auth/` (device pairing, PIN sessions, overrides), `orders/`
  (service: create/revise/submit/cancel/fulfillment), `routes/`, `ws/` (ticketed sockets,
  per-location topics), `idempotency/`.
- `apps/pos` terminal: `shell/` (state machine, outbox owner, banner, feed), `login/`,
  `orderType/`, `order/` (entry screen, ticket, sheets, override), `builder/` (pizza),
  `board/` (open orders), `sync/` (local order + order client), `outbox/` (IndexedDB queue
  + drainer), `api/` (hub calls).
- `apps/admin` menu editor with sign-in. `tests/pricing/fixtures` owner-verified cases.

---

## 8. Prompt to start the next session (paste as-is)

> You are the lead engineer continuing Cassidy's Pizza POS in `C:\Dev\cassidys-pos`, a
> custom local-first pizza point-of-sale replacing SelbySoft SP1, built from the owner's
> research and blueprint (never from SelbySoft's software). Start by reading
> `docs/HANDOFF.md`, then `CLAUDE.md`, `docs/PROGRESS.md` (the "Current task" line and the
> newest session-log entries), `docs/FABLE_PROMPT.md`, and the blueprint sections the task
> needs. Work the build loop: plan → test first → implement → verify (run it in a browser
> against the hub when the change is visible) → self-review → document → commit with
> `node scripts/ship.mjs` → record in PROGRESS. Keep the non-negotiables: integer cents,
> the hub is the only pricer, no card data in our code (Stripe Terminal only), events and
> idempotency keys for every order change, tests for everything, never weaken a failing
> test. Stop at the human gates (payments, destructive data, real pricing policy, the live
> shop, spending, scope) and log owner decisions in `docs/OPEN_QUESTIONS.md`; milestone
> close is a self-review, the owner does not want sign-off questions. Use helper agents only
> for narrow, file-scoped work you integrate and commit yourself. Keep progress on disk at
> every step: context fills up. Skill adaptations were approved and the build resumed.
> The owner resumed on 2026-11-08; continue the next unblocked task from PROGRESS.
> M5 available operational scope is reviewed; T09b/T10 awaits Q-18/H-PAY before M6.
> Read current PROGRESS for gated branches and the exact resume point. Leave
> `docs/CassidysPOSDebugReview` for the M10 hardening phase. Before any realtime test, kill
> stale hub processes (see HANDOFF §4). When you finish a task, say in plain language what
> now works, what you checked, and what the owner still has to decide.
