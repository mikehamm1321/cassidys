# Promised-time estimate v1 — M4-T11

The hub assigns an estimate when an order is accepted. For immediate orders:

`accepted time + base minutes for fulfillment type + min(active orders × load minutes, load cap)`

Q-33 defaults are **development placeholders**, not Cassidy's confirmed service
times: pickup/dine-in 15 minutes, delivery 30, catering 45; 2 minutes per active
order, capped at 60 extra minutes. Six `PROMISE_*` variables in `.env.example`
configure these values; each must be an integer from 0 through 360. The owner must
confirm actual preparation and delivery allowances before shop rollout.

The load is distinct active production orders, not tickets or line quantities.
An order at Make and Expo counts once. Only the latest production revision at
each station counts; superseded tickets, completed/cancelled orders and scheduled
morning-paper history do not count. One unfinished station keeps an order active.
This is a simple workload estimate, not a station-capacity reservation or a promise
that concurrent orders finish at distinct times.

An explicit scheduled request retains its requested timestamp regardless of load.
Its separate `SCHEDULE_PREP_LEAD_MINUTES` activation rule is unchanged. Elapsed
minutes are calculated on instants, including across daylight-saving changes;
screens format the result in the shop timezone.

The `OrderSubmitted` event carries the estimate and its inputs. The revision
snapshot and `orders.promised_at` preserve it; production tickets carry the same
timestamp for KDS and kitchen paper. Ordinary note/item edits and firing do not
silently move the accepted target. Changing fulfillment type or scheduled time
while still ACCEPTED records a new internal `PromiseEstimated` event in the same
revision. Terminals cannot send that event through the edit API.

POS shows **Estimated by** after acceptance, on the board and the sent order's
ticket. Drafts do not invent a local estimate; pending offline edits hide the
ticket's confirmed estimate until the hub answers. KDS and paper show the same
target. Existing orders without an estimate stay without one; this task does not
retroactively invent historical commitments. Receipt formatting already supports
a supplied promised timestamp; payment/receipt issuance remains the M6 gate.

Evidence: pure rule/replay tests, isolated hub tests for two-station counting,
superseded revisions, completed tickets, morning-paper exclusion, event audit,
retiming and rejected client injection; POS/KDS display tests. Live synthetic order
#12 sent at 5:28 p.m. showed 5:43 p.m. on POS board, ticket and Expo KDS at 1024×768.
It was cancelled after verification, with zero active all-day count. Screenshots:
`logs/m4-promised-board.png`, `logs/m4-promised-kds.png`. No real hardware or payments
were used.
