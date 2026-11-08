# @cassidys/app-pos

Employee touchscreen POS (React PWA)

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Order-taking terminal (M3)

`src/shell/Shell.tsx` is a small state machine, not a router: `pairing → login → orderType →
order / board`. Every screen sits under the kit's `StatusHeader` (location from `GET /v1/menu`, signed-in
employee, hub light from `GET /v1/health` every 10 s, Sign out).

- `src/api/`: token storage (`cassidys.pos.deviceToken` in localStorage,
  `cassidys.pos.staffToken` in sessionStorage), the `request()` helper (both auth headers, error
  envelope → `ApiError`, 401 → signed out, `Idempotency-Key` via `crypto.randomUUID()`).
- `src/login/`: pairing (six digits on the kit `Numpad`) and PIN sign-in (`PinPad` with an optional
  staff picker).
- `src/orderType/`: Delivery / Pickup / Dine-in / Future tiles with F5–F8; Dine-in asks for a table,
  Future for a date/time. Offline orders queue locally after a successful sign-in/menu load.
- Idle lock after `idleTimeoutSeconds` from the login response; any 401 returns to the PIN screen.
- `src/order/`: category/item grids, hub-priced ticket, options, notes and manager approval.
- `src/builder/`: whole/halves/thirds/quarters pizza builder with live hub quotes.
- `src/board/`: open orders, filters, lifecycle actions and sent-order editing.
- `src/outbox/` and `src/sync/`: IndexedDB commands replay with their original idempotency keys.
  Offline edits show pending prices and suppress totals until the hub answers.

Order-entry shortcuts: F1–F8 categories; digits set the next item's quantity (1–99,
digits within one second combine); Tab then Enter activates an item once. Quantity
passes into options and pizza building, then resets. Escape clears a pending quantity
before backing out; Ctrl/Cmd+S sends. Sheets and builders isolate background commands.
F9 opens/leaves the board from the order-type/board screens. Ctrl+P waits for M6.

Dev: `pnpm --filter @cassidys/app-pos dev` (proxies `/v1` to the hub on :4000). Tests use the
scripted fetch in `test/fake-hub.ts`.
# Print manager (M4-T08)

Owner/manager sessions with PRINT_MANAGE can open Print manager from the order-type
screen or F10. It shows configured printers and up to 200 jobs, prioritizing uncertain
and failed work. Reasons are required for test print, retry, backup routing and reprint.
Only known-unsent work retries; uncertain output requires checking paper and requesting
an explicit labeled copy. The hub enforces every permission and state restriction.

Before transmission, a pending action is saved in sessionStorage under the employee's
ID. Lost responses, server failures and auth expiry preserve its key across reloads;
"Check same request" recovers the existing result. A definitive rejection or success
clears it. Physical printer health stays unobserved until M4-T12 connects hardware
observations. This screen never opens a browser print dialog or a raw printer socket.

## Customers (M5-T02)

`src/customers/` provides phone lookup, explicit shared-number selection, multiple
contact choices and inline profile editing. The hub resolves customer references
into immutable order snapshots. CUSTOMER_VIEW/EDIT gate the screen/actions; queued
selections show pending instead of inventing confirmation. Persisted profile-save
commands keep their original IDs/keys/body across lost replies, reload and sign-in,
scoped by device/employee/command. See `docs/specifications/CUSTOMERS.md` for recovery
and privacy limits. Live acceptance passes via tests/e2e's smoke:customers command;
see docs/milestones/M5-T02-verification.md for evidence.

## Repeat recovery (M5-T04b1)

Reviewed repeat intents save their body/key and pending local cart/revision in one
IndexedDB transaction before the first request. The outbox can atomically replace
the matching saved order during acknowledgement, without overwriting a different
order or later edits. The drainer persists matching final snapshots before its UI
hook. Shared store/reload tests cover these boundaries. Initial sends and background
replay coordinate ownership of the same entry; reload frees it for replay.

Order history opens from the attached customer on the ticket. It loads older pages
with the hub's exact cursor, labels cancellations and offers repeat review for an
empty, confirmed draft. Before/current item, discount, fee, tax and total figures
come from the hub; unavailable selections block confirmation. Saved notes and
current recipes remain visible for review. A rejected confirmation requires fresh
review. Live Edge/hub checks include a lost repeat reply and reload/replay; see
docs/milestones/M5-T04-verification.md and specifications/ORDER_HISTORY.md.

