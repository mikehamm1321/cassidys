# M1 Acceptance Report — Repository, platform and foundations

- **Date:** 2026-11-07
- **Lead:** Fable 5.1 (Claude Code)
- **HEAD:** `17b1a14` on `main` (24 commits since project setup)
- **Owner sign-off (H-MILESTONE):** ☐ pending

## Exit criterion (BLUEPRINT §17, M1)

> A new machine installs, migrates, tests and starts the API reproducibly; boundaries enforced.

**Met**, with one caveat stated below.

Evidence from a fresh `git clone` into an empty scratch folder on the dev PC (no copied
`node_modules`, no `.env`), following only what the repo contains:

| Step | Result |
|---|---|
| `pnpm install --frozen-lockfile` | OK in 2.3 s (pnpm store warm); `prepare` installed the pre-commit hook (`core.hooksPath = scripts/hooks`) |
| `pnpm check` (lint, typecheck, test, boundaries) | 29/29 lint tasks, 24/24 typecheck tasks, 29/29 test tasks, boundaries 18/18 |
| `pnpm test` with `TEST_DATABASE_URL` exported | **431 tests passed, 0 suites skipped** (Postgres suites included) |
| `pnpm db:migrate` against the Docker Postgres | applied `2026110601_foundation`; `db:status` reports it |
| `pnpm --filter @cassidys/app-api start` with `DATABASE_URL` | `GET /v1/health` → `{"status":"ok", …, "checks":{"database":"ok"}}` |
| `pnpm format:check` | clean |

Caveat: "new machine" was exercised as a clean clone on the same Windows 11 PC. A different
machine (and Linux) will be exercised by CI once a GitHub remote exists; the workflow is
committed (`.github/workflows/ci.yml`) and the dev-setup runbook covers a from-zero install.

## Tasks

| ID | Task | Status | Commit |
|---|---|---|---|
| M1-T01 | Monorepo foundation (pnpm, Turborepo, strict TS, ESLint, Prettier) | done | `69d06ee` |
| M1-T02 | ADR-0001…0009 and template | done | `5a1864b` |
| M1-T03 | Workspace skeletons + scaffold generator (28 workspaces) | done | `11c8f66` |
| M1-T04 | Dev Postgres compose, Kysely, migration runner, foundation migration | done, verified | `e4757bd`, `e6aeb4f` |
| M1-T05 | Dependency boundaries (ESLint) + 18-probe check | done | `b4b6a13` |
| M1-T06 | Integer-cent money utilities (311 tests, 100% branches) | done | `109324f` |
| M1-T07 | Clock/IdGen ports, UUIDv7 generator, test fakes | done | `32135f7` |
| M1-T08 | Fastify hub API skeleton (config, logging, errors, health, request ids) | done | `a00cd47` |
| M1-T09 | Idempotency-Key middleware on `idempotency_keys` | done | `2024286` |
| M1-T10 | Transactional outbox, polling worker, dead letter, realtime pump | done | `782e3d9` |
| M1-T11 | WebSocket hub, typed topics, seq/replay, client with resync | done | `dc44a92` |
| M1-T12 | CI workflow + compact summarizer | done | `90c85b3` |
| M1-T13 | Secret-scanning pre-commit hook | done | `90c85b3` |
| M1-T14 | Backup/restore scripts + round-trip verification | done | `47240f6` |
| M1-T15 | Dev-setup runbook | done | `90c85b3` |

Deferred or split: none. Follow-up fixes inside M1: `54cb18b` (boundary probe on Windows),
`24d885b` (per-suite test databases), `17b1a14` (Turbo env passthrough; found by this report's
fresh-clone check and would have silently skipped DB tests in CI).

## Tests

| Workspace | Tests | Notes |
|---|---|---|
| `@cassidys/domain` | 330 | money (311 incl. 20 fast-check properties ×1000), ports/UUIDv7 (20) |
| `@cassidys/app-api` | 32 | health/errors (12), realtime over real sockets (6), idempotency memory (9) + Postgres (4), outbox→realtime (1) |
| `@cassidys/testing` | 23 | FakeClock, SequenceIdGen |
| `@cassidys/database` | 20 | migrations (6), dev guard (3), outbox unit (3) + Postgres (8) |
| `@cassidys/realtime` | 7 | client gap/epoch/resync logic with a scripted socket |
| other 23 workspaces | 1 each | scaffold placeholder tests |
| **Total** | **431** | all green in the fresh clone with a database |

Boundary probes: 18/18 (14 violations rejected, 4 allowed controls clean).

## Performance (dev PC, Docker Postgres)

- Realtime publish → receive on two clients: < 300 ms asserted (observed single-digit ms on localhost).
- `pg_dump` 13.9 KiB in 227 ms; restore 216 ms (tiny data; real numbers come with M10 load tests).
- No other §15.3 targets apply yet (no orders, no printing).

## Demo

1. `docker compose -f infra/local/docker-compose.yml up -d` → `pnpm db:migrate` → `pnpm --filter @cassidys/app-api dev`.
2. `curl http://127.0.0.1:4000/v1/health` shows `database: ok`.
3. `pnpm db:verify-backup` prints the per-table row-count comparison and `PASS`.
4. `pnpm check` is the gate every commit passes; the pre-commit hook blocks staged secrets.

## Known limitations

- No authentication on the API or WebSocket yet (M3-T02: PIN sessions and device tokens).
- The outbox pump and realtime hub are in-process; `services/worker` has no real handlers until printing (M4) and cloud sync (M8).
- Idempotency key purge is not scheduled (worker maintenance job, M4/M10).
- `apps/pos`, `apps/kds`, `apps/admin` and the other UI workspaces are skeletons.
- Placeholder data only; no owner answers (Q-01…Q-25) have been applied.

## Open questions affecting M2

Q-01 (tax rate), Q-02 (half-topping price), Q-03 (half-and-half policy), Q-04 (topping counting / substitutions), Q-05 (coupon stacking), Q-06 (delivery fee + taxability). M2 proceeds on configurable defaults labeled `placeholder`; M2-T17 needs the owner's verified fixtures.

## Delegation metrics (sessions 1–2)

4 task cards issued (M0 kit, T06, T07, T12/13/15); 4 accepted first time; 0 rejected; every output verified (no commits, owned paths only) and integrated by the lead.
