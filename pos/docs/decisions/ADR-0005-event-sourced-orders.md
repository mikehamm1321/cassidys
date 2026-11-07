# ADR-0005: Event-sourced order revisions with a relational read model

- **Status:** Accepted
- **Date:** 2026-11-06
- **Related tasks:** M3-T01, M3-T11, M3-T13, M6-T09

## Context
Orders are edited by several terminals, sometimes after being sent to the kitchen; staff need an audit trail for voids, discounts and refunds; devices may work briefly offline and replay; finalized prices must survive later menu changes.

## Decision
Every change to an order is an **append-only event** (`LineAdded`, `LineVoided`, `OrderFired`, `PaymentCaptured`, and so on) carrying device, employee, device time, hub time and the order revision. The hub stores events in `order_events` and maintains a **relational read model** (`orders`, `order_lines`, and so on) in the same transaction for queries and reports. Each submitted revision snapshots names, prices, tax treatment and recipe version. Conflicts between terminals merge at the event level; conflicting *payments* are never auto-resolved and go to a manager exception queue.

## Alternatives considered
- **Plain CRUD with an audit-log table:** simpler, but overwrites lose the ability to replay offline edits and to explain how a total came to be. Rejected.
- **Pure event store with no read model:** reporting and ad-hoc queries become painful. Rejected.
- **CRDT documents per order:** attractive for offline merges, but money semantics (no duplicate payments) don't fit "last writer wins" or automatic merges. Rejected for v1.

## Consequences
- Good: full audit trail, a replayable terminal outbox, immutable finalized revisions; kitchen "MODIFIED" tickets can be derived from event deltas.
- Bad: more code than CRUD; projections must be kept in sync (tested in M3-T01); event schema changes need versioning in `packages/contracts`.
