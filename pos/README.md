# Cassidy's Pizza POS

A custom, local-first point-of-sale system for Cassidy's Pizza, replacing SelbySoft SP1.
One shop. The hub (a Windows mini-PC with PostgreSQL on the shop's network) is the source of
truth; ordering, printing and the kitchen keep working when the internet is down.

This repository is private. It holds no customer data, no payment keys and no card data.

## Where to start

| You want to                                 | Read                                               |
| ------------------------------------------- | -------------------------------------------------- |
| Know what is built and what is next         | `docs/PROGRESS.md` ("Current state", then the log) |
| Know what to build, why, and in what order  | `docs/BLUEPRINT.md`                                |
| See the decisions waiting on the owner      | `docs/OPEN_QUESTIONS.md`                           |
| Set up a development PC                     | `docs/runbooks/dev-setup.md`                       |
| Try the POS at home                         | `docs/runbooks/try-it.md`                          |
| Install the hub at the shop                 | `docs/runbooks/hub-install.md`, then the go-live checklist |
| Bring the data back after a failure         | `docs/runbooks/disaster-recovery.md`               |
| Work on it as an AI session                 | `AGENTS.md`, then `docs/FABLE_PROMPT.md`           |

## What is in here

- `apps/api`: the hub (Fastify, PostgreSQL). It prices every order, keeps the order and
  payment state, and feeds the printers and screens through durable queues.
- `apps/pos`: the cashier terminal. `apps/kds`: the kitchen screen. `apps/driver`: the
  driver's phone page. `apps/admin`: the back office. All four are served by the hub.
- `apps/ordering` and `apps/cloud-api`: the customer website and its service, which hand
  orders to the hub.
- `packages/`: shared code. `pricing` is the only place a price is computed; `domain` holds
  the rules; `database` the migrations and stores; `contracts` the shapes on the wire; `ui`
  the touch components; `printing` the ticket and receipt layouts.
- `scripts/hub`, `scripts/backup`: install, upgrade, backup and restore for the hub PC.
- `docs/`: blueprint, specifications, decisions (ADRs), runbooks, security and training.

## Working rules (the short version; the full list is in `AGENTS.md`)

- Money is integer cents. Clients never compute an authoritative total.
- No card data in this software. In the shop, cards are charged on the shop's own terminals
  and the POS records Cash or Credit (ADR-0014).
- No task is done without tests. `pnpm check` is the gate; `node scripts/ship.mjs` runs it
  and commits only when it is green.
- Tests need PostgreSQL: set `TEST_DATABASE_URL` (see `docs/runbooks/dev-setup.md`).
- Node 26 and pnpm 10 (`.node-version`, `packageManager` in `package.json`).

## Commands

```bash
pnpm install
pnpm db:migrate        # apply database migrations (additive only)
pnpm db:seed           # a development menu and dev staff (never in production)
pnpm check             # lint, typecheck, every test, package boundaries, build
node scripts/dev/check-pkg.mjs app-pos   # the same for one package, with a short summary
```
