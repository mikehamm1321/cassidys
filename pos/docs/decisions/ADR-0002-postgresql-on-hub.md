# ADR-0002: PostgreSQL on the hub (supersedes the SQLite mention in early notes)

- **Status:** Accepted
- **Date:** 2026-11-06
- **Related tasks:** M1-T04, M1-T14, M10-T04

## Context
Early project notes (the first draft of the `local-first-pos` skill) named SQLite in WAL mode for the hub. The blueprint's data model has about 73 tables, concurrent writers (several terminals, the worker, the print spooler, the sync service), reporting queries, row-level locking for order-number allocation, and a durable job queue.

## Decision
The hub database is **PostgreSQL 17+**, installed as a Windows service on the hub. Access goes through Kysely with SQL migrations in `packages/database`. Dev and CI use Postgres in Docker (or a native install where Docker is unavailable). The durable job/outbox queue is Postgres-backed.

## Alternatives considered
- **SQLite (WAL):** excellent for a single writer and a tiny footprint, but the single-writer lock becomes a bottleneck with several services writing concurrently, and row-level locking for allocation is weaker. Rejected for the hub; still fine for client-side caches if ever needed.
- **Embedded Postgres via an npm package:** convenient for dev, but downloads binaries at install time and adds a supply-chain surface. May be revisited for tests only.

## Consequences
- Good: real transactions and row locks, mature backup tooling (`pg_dump`, WAL archiving), straightforward reporting, the same engine in the cloud (managed Postgres).
- Bad: heavier install on the hub; needs a service, backups and monitoring (M10). Dev machines need Docker or a native Postgres (dev-setup runbook, M1-T15).
- The `local-first-pos` skill was updated to say PostgreSQL.
