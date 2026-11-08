# Driver shifts — M5-T07

## Scope and policy boundary

An operational driver shift records who is available for delivery and the declared
starting cash bank in integer cents. It is separate from payroll/time-clock records
(M9) and does not issue cash, debit a drawer, collect a payment or settle a balance.
The bank is explicitly entered; no $20 default is activated from the unanswered
Q-18 placeholder. Actual bank, pay/reimbursement and settlement policy remains Q-18;
financial reconciliation belongs to T10/M6. All verification uses synthetic staff.

## Planned invariant and permissions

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
be edited. Closing is not settlement; bank/event history remains intact. T08 must
add the active-run close/availability guards when runs exist, before dispatch ships.

Store command lock order: location then shift/employee. Source keys are scoped to
staff/device at the API boundary. Shared roster is bounded with explicit truncation,
lists only open shifts, and exposes current staff active state so an inactive driver
cannot appear dispatchable. Detail reads require self or manage permission.

## Verification plan

Red-first contracts/schema/store tests: integer/safe bounds, foreign/inactive/non-driver
rejection, concurrent opens, durable retry after connection/cache loss, stale competing
updates, closed-state guards, bank immutability, atomic notification rollback and
append-only events. HTTP tests enforce self/manage/read privacy and scoped idempotency.
Then build the small POS roster/clock-in workflow and verify it in installed Edge
against one clean development hub; real cash and payroll remain untouched.
