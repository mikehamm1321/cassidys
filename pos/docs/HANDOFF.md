# Handoff: Cassidy's Pizza POS — where the build stands and how to continue

> **Out of date since 2026-11-11.** Kept for its working method. For where the project stands, read "Current state" in `docs/PROGRESS.md` and `docs/OWNER_TODO.md`; where this file and those disagree, they are right.

**Updated:** 2026-11-08 (Codex continuing Fable's work).
**For:** the next lead engineer (human or model) continuing from the blueprint with
access to this folder. Everything here is also in the repo; this page is the map.

**Latest continuation:** paused at the owner's requested Opus takeover after
T03a2b4 gateway/recovery7a1a24f. Its copyable continuation prompt and exact limits were in
docs/OPUS_HANDOFF.md, removed 2026-11-28 (`git show b5b1bba:docs/OPUS_HANDOFF.md`). Reservations77e65cf, journal9b95c59,
SDK transport6484cd9 and internal gateway7a1a24f passed independent reviews/full
gates. Latest relevant tests: database202/contracts53/payments111;24 check tasks,
33 test tasks,18/18 boundaries, formatting and secret scan. Dev migrations through
0820 applied; hub stopped. Next T03a2b5 integrates scheduled recovery/status,
explicit decline retry, actual guarded sandbox smoke, then T05 routes/UI/browser.

Q-38 already approves isolated TEST sandbox configuration and M6-T03–T05. Reuse
Cassidy's sandbox/location/simulated reader from runbooks/stripe-sandbox-setup.md.
The restricted key in ignored .env.stripe-sandbox passed known-resource read checks;
write permissions and real sandbox checkout remain untested. No provider payment
mutation or public checkout is claimed. The inbox is not an authenticated webhook
endpoint, and recovery has no background scheduler yet. Original processor/account/
environment/reader and adapter versions must survive retries/default changes.

M5 available software is self-reviewed in milestones/M5-acceptance.md; cash shipped
3769498 and browser cleanup832463e. Q-18/Q-35/Q-36/Q-37 are answered. Live payments,
shop activation and the remaining human gates still apply. See PROGRESS for state.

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
9. `docs/OPUS_HANDOFF.md` (removed 2026-11-28; `git show b5b1bba:docs/OPUS_HANDOFF.md`) — the owner-requested takeover prompt and final M6 checkpoint.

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
and settlement now work through3769498; actual card-provider work remains M6, AI phone M7, online M8.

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
| Dev PINs (dev database only) | owner 1234, cashier 2345, manager 3456 — placeholders, never production |
| Edit scripts | long multi-file edits as `.mjs` files run with node (shell heredocs with backticks break in Git Bash); run prettier before exact-string edits |

Live-check gotchas: the staff session locks after 120 s idle (act in batches); the dev
proxy turns a dead hub into 502 (the queue behaves the same as with a real connection
refusal); **before any realtime test kill stale hub processes** — a leftover
`pnpm start` from an earlier day silently stole outbox events (T-03).

## 5. Next steps, in order (from PROGRESS "Current task")

1. **Paused for Opus takeover at owner request.** Current task completed/committed;
   the owner can supply the prompt in OPUS_HANDOFF (git history, b5b1bba) to the next lead. Approved skill
   adaptations remain authoritative alongside the existing project rules.
2. **M6 integration next, within Q-38.** Gateway/recovery7a1a24f is internal and tested.
   Finish scheduled recovery/status and explicit decline retry, guarded actual
   sandbox acceptance, then T05 checkout routes/UI/browser. Do not redo setup or ask
   again for sandbox-only approval. Dev migrations through0820 are applied and
   synthetic history retained. Efficiency review and DELEGATION §6b guide scoped
   checks/reusable tooling; their historical resume paragraphs do not override this
   checkpoint. Real phone Q-12, geocoder Q-34, areas Q-06 and export/import M0-T06/
   H-DATA remain gated. Reuse smoke:cash/dispatch/customer runners, restore loc_main
   after browser work and inventory stale hubs before realtime checks.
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
> M5 operational/cash software is reviewed; continue the M6 checkpoint in PROGRESS.
> Read current PROGRESS for gated branches and the exact resume point. Leave
> `docs/CassidysPOSDebugReview` for the M10 hardening phase. Before any realtime test, kill
> stale hub processes (see HANDOFF §4). When you finish a task, say in plain language what
> now works, what you checked, and what the owner still has to decide.
