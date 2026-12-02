# ADR-0008: Cloud provider for the control plane

- **Status:** Accepted 2026-11-10: **Replit** (owner: cassidyspizza.com is already hosted there, Q-58). One always-on Node deployment with Replit PostgreSQL runs the ordering service and storefront (ADR-0015); secrets in Replit Secrets; no provider-specific code. Off-site backups (Q-19) are a separate choice.
- **Reopened in part 2026-11-29 (wave 21):** the database, not the host. Replit's PostgreSQL is billed per active hour and the hub's calls every few seconds keep it active all day (about $117 a month); Replit's publish also copies development tables, while the ordering service creates its own. Until the owner answers Q-145, the deploy runbook gives the service an outside PostgreSQL as `ORDERING_DATABASE_URL`. The Replit Reserved VM for the service stands.
- **Date:** 2026-11-06
- **Related tasks:** M7, M8-T01, M8-T02, M10-T04; owner question Q-19

## Context
The cloud control plane needs a managed PostgreSQL, a small always-on container or serverless host for the cloud API and the online storefront, object storage for encrypted backups, and a reachable HTTPS endpoint for Stripe webhooks and the AI phone agent. Until M7, nothing in the build depends on the cloud.

## Decision
Deferred. Candidates to evaluate in an M7 kickoff spike: Fly.io or Railway (simple containers plus Postgres), AWS (Lightsail or ECS plus RDS), or Supabase/Neon for Postgres with a separate container host. Criteria: monthly cost at Cassidy's scale, managed Postgres with point-in-time recovery, simple deploys from CI, a US region near the store, and no vendor lock-in in application code (Fastify and Postgres run anywhere).

## Alternatives considered
Listed above; none chosen yet.

## Consequences
- Until decided, `apps/cloud-api` and `infra/cloud` stay skeletons; the hub's sync service targets a generic HTTPS API defined in `packages/contracts`.
- Spending on a provider is gate H-SPEND.
