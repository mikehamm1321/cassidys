---
name: local-first-pos
description: >-
  Architecture rules that keep Cassidy's POS taking orders when the internet or
  cloud is down: local-first storage, LAN sync between terminals and the
  kitchen, order IDs, and conflict handling. Use whenever designing or changing
  data storage, order state, sync between devices, the kitchen display,
  networking, or anything that could fail when the shop loses internet.
---

# Local-first architecture for Cassidy's POS

The shop must keep ringing up and cooking orders on a Friday rush with the
internet down. The cloud is a backup and reporting target, never a dependency
for taking an order.

## Topology

- **Shop hub**: one always-on mini PC on the shop LAN runs the hub service
  (order store, WebSocket sync, print service, Stripe server calls). It is the
  source of truth inside the building.
- **Terminals and kitchen display**: browser clients (tablets, monitors) on the
  LAN. The hub is authoritative; each client keeps a menu cache and an
  **outbox** in IndexedDB so the open cart and any submits survive a hub
  blip, then replays them once over WebSocket/REST when the hub returns.
- **Cloud**: receives a replicated copy from the hub for back-office reports and
  off-site backup. Nothing in the order flow waits on it.

## Hard rules

- **Write locally first.** An action (add item, send to kitchen, close check)
  commits to the device's local store and updates the UI immediately, then
  syncs. Never block the cashier on a network round trip.
- **IDs are generated on the device** (UUIDv7 or ULID), never by a server
  auto-increment. Human-facing order numbers (#142) are assigned by the hub
  and shown once known; until then show a short temporary code.
- **Event log, not overwrite.** Store order changes as append-only events
  (`ItemAdded`, `ItemVoided`, `SentToKitchen`, `PaymentRecorded`, ...) with
  device ID, staff ID and timestamp. Current order state is derived from
  events. This gives an audit trail and makes merges predictable.
- **Conflicts**: two terminals editing the same open check merge by event.
  Payments and voids are never auto-dropped; if two payments land on one
  check, flag it for a manager instead of guessing.
- **Sync and cloud messages retry until acknowledged.** Track per-device
  "last acknowledged event" and resend after reconnect. Printing is the exception:
  known pre-write failures retry, but potentially delivered jobs become UNKNOWN
  for staff reconciliation (escpos-printer); do not blindly replay them.
- **Show connection state** on every screen: LAN-to-hub status, internet
  status, and the count of events not yet backed up to the cloud.
- **Persist across restarts.** Reloading a tablet or rebooting the hub must
  lose nothing. Request persistent storage (`navigator.storage.persist()`) on
  clients; the hub uses **PostgreSQL** (ADR-0002) with backups every 5 minutes
  and a nightly encrypted off-site copy.
- **Online ordering pauses itself** when the hub hasn't checked in with the
  cloud for 60 seconds, so no customer is told an order was accepted that the
  kitchen never receives.

See `docs/BLUEPRINT.md` §5 (architecture, failure-mode matrix) for the full design.

## Card payments when the internet is down

Card authorization needs Stripe, so it needs internet. Decide the offline
policy explicitly rather than letting it fail silently:
- Default: switch the terminal to "Cash only — card offline" with a clear
  banner, and keep taking orders.
- Stripe Terminal offline mode (store-and-forward) exists only for some SDKs
  and readers and carries the risk of later declines. Check current Stripe
  docs before relying on it, and only enable it with owner sign-off and a
  per-transaction limit.

## Money

- All amounts are **integer cents** end to end. No floats in storage, math or
  the wire format.
- Tax comes from the hub pricing snapshot. The current placeholder rule rounds
  half-up once per tax category per order (MENU_PRICING_SPEC section 10); Q-01 and
  H-MONEY-POLICY still gate the owner's real rounding policy. Clients only display.

## Testing

- Integration tests must cover: hub unreachable while adding items; terminal
  reload mid-order; two terminals editing one check; internet down while the
  LAN is up; and the backlog draining after reconnect with no duplicates.
