# Handoff: Cassidy's Pizza POS — where the build stands and how to continue

**Written:** 2026-11-07, end of session 3 (Fable 5.1 as lead engineer).
**For:** the next lead engineer (human or model) continuing from the blueprint with
access to this folder. Everything here is also in the repo; this page is the map.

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
- **M3** first order-taking slice — done: T01–T08, T10–T14. Open: **T15** (keyboard
  shortcut audit; digits-for-quantity and Enter-add are the gaps, Ctrl+P waits for M6),
  **T16** (demo script `docs/milestones/M3-demo.md`), the **M3 acceptance self-review**
  (`docs/milestones/M3-acceptance.md`, follow `M2-acceptance.md`), and **T09** combo builder,
  deferred because the owner's menu has no combos (Q-32).
- Latest commits on `main` (newest first): 4130ff3 T10/T11 edit/cancel sent orders with manager
  approval · 805709b T14 open orders board · 40ec523 T13 terminal outbox · c997d05 T07/T08/T12
  order entry, pizza builder, live feed · ee86721 T06 POS shell · 9a56d7b T12 hub side.
- Everything above was checked live in a browser against the hub (session log has the
  evidence: prices, order numbers, database rows).

### What works end to end today

Pair a terminal (`pnpm hub:pair` prints a code) → PIN sign-in → order type → three-panel
order entry → pizza builder (sizes, crust, sauce, cheese, halves/thirds/quarters,
toppings, live hub price) → live ticket with free ranch → Send (submit + fire) → open
orders board on every terminal (realtime + 30 s poll) → lifecycle steps from the board →
edit or cancel a sent order with a manager PIN → the hub down: keep ordering, queue,
replay in order when it is back (`docs/runbooks/hub-failure.md`).

Not built yet (by design, later milestones): printing and KDS (M4), customers and delivery
(M5), payments and cash (M6), AI phone (M7), online ordering (M8).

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

1. **M3-T15** shortcut audit against BLUEPRINT §13.4: add digits-for-quantity and
   Enter-add on the order screen; keep F1–F8, F5–F8, F9, Ctrl+S, Esc; tests per shortcut.
2. **M3-T16** demo script `docs/milestones/M3-demo.md`: the end-to-end story above, with the
   owner's example 1 (half Combination / half pepperoni Large = 34.29 + 3.34 tax = 37.63,
   one free ranch) and the hub-down drill.
3. **M3 acceptance self-review** `docs/milestones/M3-acceptance.md`: exit criteria from the
   blueprint, evidence, gaps (T09 deferred, promised time moved to M4-T11, totals offline,
   kit backlog), then mark M3 closed in PROGRESS.
4. **M4** kitchen printing and KDS: start at M4-T01 with the `escpos-printer` skill;
   printer models are still TO CONFIRM (Q-08). The outbox topics `kitchen.*` and the
   `printers.*` prefix already flow through the realtime hub.
5. Carry the backlog: T-03 single-instance outbox pump (M10), Tile `shortcut` prop and
   StatusHeader wrapping (`packages/ui`), a terminal price estimate offline only if the owner
   asks (H-SCOPE), ADR-0008 cloud provider before M7.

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
> every step: context fills up. The next tasks are M3-T15 (shortcut audit), M3-T16 (demo
> script), the M3 acceptance self-review, then M4 kitchen printing and KDS. Leave
> `docs/CassidysPOSDebugReview` for the M10 hardening phase. Before any realtime test, kill
> stale hub processes (see HANDOFF §4). When you finish a task, say in plain language what
> now works, what you checked, and what the owner still has to decide.
