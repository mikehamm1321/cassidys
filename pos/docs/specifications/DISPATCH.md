# Grouped delivery dispatch — M5-T08

## Q-35 update — approved and implemented2026-11-08

Owner approved driver failure reports with reasons, manager-only retry/cancel and
mandatory disposition of every failed stop before run closure. M5-T08d adds
atomic audited exception commands and OUT_FOR_DELIVERY→READY/CANCELLED transitions.
Retry requires manager confirmation that food is ready. Preserve old attempt/run
history and successful stops; release an order for reassignment only through the
resolved exception, with database uniqueness retained. Do not mistake resolved
failure for delivery. No automatic price, payment or refund changes. The sections
below include historical checkpoints; this extension permits return once each
stop is delivered or manager-resolved. See M5-T08d-verification.md for evidence.

## Scope and sequencing

The dispatcher selects one to three READY delivery orders and an open, available
driver shift, explicitly orders the stops, and confirms departure. Departure is
the durable assignment point; selecting cards does not reserve orders. Competing
terminals must receive a conflict, never double-assign an order or driver. There
is no automatic route optimization, external map service or financial mutation.

T08a makes the existing order revision writer composable inside one caller-owned
transaction. T08b adds run persistence, constraints, commands and scoped HTTP
access. T08c adds the board, late warnings and offline zone/address view, then
live browser verification. T09 reuses the run commands from the driver mobile UI.
Q-06 real areas/fees, Q-18 settlement policy and Q-34 geocoder remain gated.

## Atomic order writes (T08a)

`OrderStore.reviseInTransaction` is the same writer used by `revise`: expected
revision, scoped order row lock, immutable events/revisions, relational projection,
production handling and outbox all remain in one path. The surrounding operation
owns commit/rollback. A foreign-location snapshot is treated as not found.

For grouped operations, lock every affected order in sorted UUID order before
taking location and shift locks. No order may be acquired later. Dispatch does not
allocate display numbers, change customer details or reprice: existing confirmed
quotes remain intact. The domain reducer still enforces order transitions.

Tests prove isolation before commit, grouped event sequences, rollback on a stale
second order, rollback on failure after a valid revision, and location scoping.
Existing single-order concurrency, numbering and scheduled-paper tests still run.

## Run persistence (T08b1)

- One active run per shift and one active assignment per order, backed by database
  uniqueness and location-scoped references. One to three distinct stops.
- Departure writes order fulfillment events, run/stops, immutable command receipt
  and an opaque dispatch outbox notification in the same transaction.
- Durable command keys replay the original acknowledgement after lost responses;
  changed content conflicts. Later changes use expected run/order versions.
- Stop delivery records fulfillment only, retaining price and payment state.
- Return releases the driver after all stops have been explicitly delivered.
  Never imply delivery or payment merely because the driver returned. The current
  blueprint has no failed-delivery transition back to READY; that exception needs
  an owner decision before adding an arrow to the state machine (Q-35). Until then,
  an unresolved stop blocks normal return and stays visible for manager attention.
- Active runs prevent shift closure or availability changes. Returning does not
  settle cash, issue reimbursement or change the starting bank.
- Run control/read access is location scoped; driver self-service is restricted to
  their run. Dispatch managers can operate other drivers' runs. Customer details
  must not leak through roster or opaque realtime notifications.

Migration2026110807 adds delivery_runs, ordered delivery_run_stops and append-only
delivery_events. Compound foreign keys keep shifts, staff and orders in the same
location. Partial unique indexes prevent more than one active run per driver/shift
or one active assignment per order. Run membership stays fixed after departure.

The strict DEPART command includes runId, shiftId, expectedShiftVersion and ordered
stops with orderId/expectedRevision. DELIVER includes expected run/order versions;
RETURN includes expected run version. Every command has a separate durable key,
canonical body/actor hash and ID/version acknowledgement. Current authorization is
checked before replay. A dedicated DELIVERY_RUN_MANAGE permission defaults to
manager/owner; only managers depart groups, while drivers can deliver/return their
own runs. HTTP exposure and permission enforcement are described below.

The ordinary order writer rejects fulfillment changes to actively assigned orders
unless called from that run's transaction; HTTP maps this to a safe409 response.
Completing an already delivered, settled stop remains allowed and retains its
assignment until the driver returns. This avoids holding one paid order open while
another stop remains outstanding. Run detail reads use repeatable-read isolation
so the version and stop timestamps describe one committed snapshot.
Departure and delivery fold the existing domain events and retain price/payment
snapshots. The run receipt stores its stop membership; realtime carries only
runId/version. Production routing continues through the existing writer.

Database tests cover three-stop retry/restart, changed-key content, competing
assignment, late outbox rollback, stale members, explicit delivery/return, retained
bank, ownership and driver eligibility, SQL uniqueness/FKs, ordinary fulfillment
bypass, simultaneous clock-out/departure, completion during a grouped run and a
read paused across concurrent delivery. The roster distinguishes On a run from
Available using the authoritative activeRunId even if a bounded board omits that run.

## Scoped HTTP reads and commands (T08b2)

`GET /v1/dispatch/board` requires DELIVERY_DISPATCH, DELIVERY_RUN_MANAGE and
CUSTOMER_VIEW. It returns ready delivery orders, active runs and their stops,
server asOf time and separate order/run truncation flags. Each list is capped at
100, with deterministic promise/creation/ID ordering for ready orders. A board
read uses four batched queries in one repeatable-read snapshot; no query per run.

`GET /v1/dispatch/mine` returns the signed-in employee's active run or null.
`GET /v1/dispatch/runs/:id` lets a manager with customer-view access read a scoped
run, including history. Other dispatch staff can read only their own active run;
foreign/coworker/returned runs are not found. Driver access to customer details
therefore ends when the run returns. Selected contact/address fields retain phone,
address and instructions but omit CRM profile/contact IDs, flags, private notes
and primary-record markers. Bank amounts are never part of these responses.

`POST /v1/dispatch/commands` requires DELIVERY_DISPATCH, a strict command and
Idempotency-Key. Store authorization enforces manager departure and own-run
delivery/return. HTTP cache scope includes location, device, staff and current
run-management permission; revoked authority cannot replay a cached managed action.
Durable receipt keys include device/staff, and replay still works after HTTP cache
loss or later run changes. Success returns only runId/version; clients must reload.
Invalid/stale/conflicting commands return safe400/403/404/409/422 responses; storage
failures return retryable503 without raw SQL diagnostics or customer data.

API tests cover permissions and their removal, raw response privacy, location and
driver isolation, cache loss, stale revisions, ordinary fulfillment bypass,
explicit delivery/return, preserved unpaid totals and ready-list truncation.

## Dispatch screen (T08c)

F3 opens Dispatch for staff with all three board permissions. Select up to three
ready orders, reorder them explicitly, choose an available driver and review before
departure. Selection retains the reviewed order/shift versions; an incoming change
requires reselection instead of silently accepting a different order. The screen
shows hub totals, unpaid/paid status, promised times, late warnings, selected
contacts and delivery instructions. Zone filtering works without an external map.

Orders and dispatch realtime subscriptions refresh on acknowledgement, events and
resync. A local monotonic display clock advances late warnings without authenticated
REST polling that would extend idle sessions. Independent authorization observers
clear private data even when another concurrent read already failed. On-run drivers
cannot depart again or close/change their shift availability.

Every command is saved under its staff/device and unique request key before sending.
Reload retains uncertain commands; Retry sends the identical body/key. No optimistic
delivery or return is shown. Storage failure prevents sending; stale-version failure
refreshes the board. Delivery and return require explicit confirmation, and return
stays blocked while any stop is unresolved (Q-35). Cash and settlement are unchanged.

See ../milestones/M5-T08-verification.md and tests/e2e/README.md for the isolated
synthetic fixture, live checks, privacy/recovery regressions and remaining gates.

## Failed deliveries (T08d, Q-35 approved 2026-11-08)

`REPORT_FAILURE` requires the run/order versions and a trimmed 1–200 character
reason. The assigned driver or dispatcher may report; the order stays
OUT_FOR_DELIVERY and assigned, with an OrderDeliveryFailed event. Delivery and
return are blocked until a manager resolves the failed stop.

`RESOLVE_RETRY` requires a new reason and `foodReady: true`; it emits
OrderDeliveryRetryAuthorized and returns the order to READY without generating
new kitchen work, even when routing configuration has changed. `RESOLVE_CANCEL`
emits OrderDeliveryCancelled, cancels fulfillment and routes a kitchen correction.
Neither command changes the quote or payment status or issues a refund.

Resolution releases only that stop's active assignment. Its original attempt,
failure, manager reason and frozen resolution snapshot remain in the run history.
Resolved read cards omit contact, delivery note and coordinates; subsequent edits
or reassignment cannot expose new details through the old driver's run. A run may
return once each stop is delivered or resolved. Returning the old run never touches
a new run's assignment; delivered stops remain delivered.

Migration2026110808 is additive. Commands, order revisions/events, assignment,
production correction, durable acknowledgement and outbox entries share one
transaction. Current manager authority is checked before cached or durable replay.
Tests cover permissions, invalid reasons/readiness, races, outbox rollback,
assignment reuse, frozen/private reads, SQL constraints, paid cancellation,
routing changes and exact replay after HTTP-cache loss.

Driver and dispatcher screens collect the reason before saving a command; retry
also requires the manager's explicit food-readiness checkbox. Failed stops display
manager attention, resolved stops display Retry authorized or Cancelled, and neither
offers a delivered action. Reasoned commands retain their exact body/key across
lost replies and reload. Acknowledgements, denials and terminal conflicts clear
stale contact data before fallible local-storage cleanup. Pending driver recovery
accepts only delivery, failure report and return commands, never manager resolutions.
