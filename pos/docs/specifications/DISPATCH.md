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

## Run behavior planned for T08b

- One active run per shift and one active assignment per order, backed by database
  uniqueness and location-scoped references. One to three distinct stops.
- Departure writes order fulfillment events, run/stops, immutable command receipt
  and an opaque dispatch outbox notification in the same transaction.
- Durable command keys replay the original acknowledgement after lost responses;
  changed content conflicts. Later changes use expected run/order versions.
- Stop delivery records fulfillment only, retaining price and payment state.
- Return releases the driver. An undelivered stop must be explicitly identified
  with a reason and returned to READY for another attempt; never imply delivery or
  payment merely because the driver returned. Its event and assignment release
  must be atomic with the run return.
- Active runs prevent shift closure or availability changes. Returning does not
  settle cash, issue reimbursement or change the starting bank.
- Run control/read access is location scoped; driver self-service is restricted to
  their run. Dispatch managers can operate other drivers' runs. Customer details
  must not leak through roster or opaque realtime notifications.

This section is implementation planning, not a claim that T08b has shipped.
