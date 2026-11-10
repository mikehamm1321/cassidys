# Driver shifts — M5-T07

2026-11-08 owner update: Q-18 now confirms a $20 starting bank, employee drivers,
cash tips retained and manager-assisted card-tip cash payout/receipt handoff.
See DRIVER_SETTLEMENT.md for the selected design. The shipped declaration-only
behavior described below is unchanged. Owner confirmed company trucks/fuel/insurance;
personal-vehicle mileage reimbursement is not part of the normal workflow.

## Scope and policy boundary

An operational driver shift records who is available for delivery and the declared
starting cash bank in integer cents. It is separate from payroll/time-clock records
(M9) and does not issue cash, debit a drawer, collect a payment or settle a balance.
The bank is explicitly entered; the screen does not pre-fill the $20 that Q-18
confirmed. Actual bank, pay/reimbursement and settlement policy is answered in Q-18
and DRIVER_SETTLEMENT.md; financial reconciliation belongs to T10/M6. All verification uses synthetic staff.

## Invariant and permissions

An active DRIVER employee may open/close their own operational shift and mark it
AVAILABLE or UNAVAILABLE. DELIVERY_DISPATCH gates access. A dedicated
DRIVER_SHIFT_MANAGE permission, defaulted to manager/owner, permits acting for
another driver. Other drivers' bank values are not included in the shared roster.
No arbitrary employee role or foreign-location employee can become a driver here.

Only one OPEN shift per location/employee (partial unique database index). It starts
AVAILABLE, with immutable declared bankCents and hub timestamps; it can switch
availability and close. Changes require the expected version and a durable command
key, append a shift event and queue an ID/version-only dispatch notification in the
same transaction. Old command retries replay their original acknowledgement even
after later changes; changed content under one key conflicts. Closed shifts cannot
be edited. Closing is not settlement; bank/event history remains intact. T08b1
blocks close and availability commands while a DEPARTED delivery run exists;
return the run before changing the shift. An old accepted command may still replay
its original acknowledgement without changing the current shift.

Store command lock order: location then shift/employee. Source keys are scoped to
staff/device at the API boundary. Shared roster is bounded with explicit truncation,
lists active DRIVER candidates with a nullable open shift, plus ineligible staff
who still have an open shift for manager closure. Closed shifts stay in history.
The `eligible` flag describes current active DRIVER status; dispatch additionally
requires an open AVAILABLE shift. Detail reads require self or manage permission.

`GET /v1/drivers/roster` returns at most100 staff entries with explicit truncation.
`GET /v1/driver-shifts/:id` returns a self/manager-only shift including the bank.
`POST /v1/driver-shifts/commands` accepts OPEN, AVAILABILITY or CLOSE, with
Idempotency-Key. OPEN requires shiftId, employeeId and bankCents. Later commands
require shiftId and expectedVersion; AVAILABILITY also requires its new value.
Responses acknowledge `{ shiftId, version }`, never a cash movement. Clients reload
the current shift after acknowledgement; replay can return an older version.

Migration2026110806 adds the scoped shift/event tables and manager permission.
Event snapshots retain each revision and declared bank. Command serialization uses
the location row, so competing opens/changes produce one accepted result. The HTTP
cache scope includes current management permission; its removal cannot replay a
previously authorized command for another driver. Store authorization precedes
durable replay too. Notifications carry only shiftId/version.

## Verification plan

Red-first contracts/schema/store tests: integer/safe bounds, foreign/inactive/non-driver
rejection, concurrent opens, durable retry after connection/cache loss, stale competing
updates, closed-state guards, bank immutability, atomic notification rollback and
append-only events. HTTP tests enforce self/manage/read privacy and scoped idempotency.
Then build the small POS roster/clock-in workflow and verify it in installed Edge
against one clean development hub; real cash and payroll remain untouched.

## POS workflow

F4 opens Driver shifts from the new-order screen for dispatch staff. A driver
without order-create access lands on this screen after sign-in. Each driver can
clock in and manage their own shift; managers see controls for other drivers too.
Starting bank begins blank and uses the existing exact decimal-to-cents parser.
The detail panel shows the hub's declared bank, availability actions and a separate
clock-out confirmation. Shared cards contain availability, never bank amounts.

Every command is saved per staff/device and command UUID before sending. A storage
write failure blocks the mutation. Lost replies retain the exact command/key over
reload and sign-out; Retry saved shift change replays it explicitly. The screen
never invents a successful clock-in or availability change. Definite rejections
permit correction only after request cleanup; storage cleanup failures retain the
request with an actionable message. Successful acknowledgements trigger fresh reads,
so an old replay acknowledgement cannot overwrite later hub state. Dispatch event,
subscription acknowledgement and resync notifications refresh the roster without
background polling. Session and request guards prevent stale reads or late replies
from exposing another staff session's state.
