# Grouped delivery dispatch — M5-T08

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
own runs. HTTP exposure and permission enforcement are T08b2, still pending.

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
read paused across concurrent delivery. No development run or real delivery
has been created by this layer. Before T08c completes, the roster must distinguish
On a run from Available and every visible workflow needs live browser evidence.
