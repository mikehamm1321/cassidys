# ADR-0001: Local-first architecture with a shop hub; cloud is the control plane

- **Status:** Accepted
- **Date:** 2026-11-06
- **Related tasks:** M1, M3-T13, M8-T02, M10

## Context
Cassidy's must keep taking orders, printing tickets and running the kitchen during an internet outage, and a Friday rush is exactly when outages hurt most. Every terminal must see the same order state within a fraction of a second. Card payments through Stripe Terminal do require internet (ADR-0003), but nothing else should.

## Decision
A **shop hub** (Windows mini-PC on the store LAN) runs the API, PostgreSQL, the pricing engine, the print spooler and the sync service. It is the **source of truth for in-store operations**. Terminals and kitchen displays are browser clients on the LAN that talk only to the hub. The **cloud** is a control plane: online ordering intake, central admin, reports, off-site backups and the Stripe webhook relay. The hub initiates all cloud traffic (outbound only); no inbound ports are opened on the store network. If the hub has not checked in for 60 seconds, the cloud pauses online ordering and tells the AI phone agent the store is offline.

## Alternatives considered
- **Cloud-only SaaS style (e.g., Vercel-hosted app):** simplest to deploy, but a dead internet link stops the store. Rejected.
- **Peer-to-peer terminals with no hub (CRDT sync between tablets):** no single point of failure in-store, but conflict resolution for payments and order numbers becomes very hard to reason about, and printers still need one owner. Rejected for v1; the event-sourced order model (ADR-0005) keeps the door open.
- **Cloud primary with "offline mode" on terminals:** offline mode in commercial POS systems is usually degraded and risky (queued payments, later declines). Rejected as the primary design.

## Consequences
- Good: outages don't stop sales; latency is LAN-local; the store owns its data.
- Bad: the hub is a single point of failure in-store, so we need a spare hub image, 5-minute backups and a 15-minute restore runbook (M10-T03/T04). Terminals need an IndexedDB outbox for hub blips (M3-T13).
- Follow-ups: hub hardware spec (BLUEPRINT §12.5), LAN HTTPS certificate for PWA features (M1/M3), heartbeat and auto-pause (M8-T02).
