# M5 acceptance self-review — 2026-11-08

**Available operational and delivery-cash software is complete.** This is a local development checkpoint, not live-shop acceptance. Q-18/Q-35/Q-36 approved the driver workflow and shared-ledger sequence. No milestone sign-off is requested.

## Blueprint coverage

| Task | Result and evidence | Remaining boundary |
|---|---|---|
| T01–T02 CRM/attachment | Normalized phones, addresses, inline lookup/edit, immutable contact snapshots, durable recovery; T02 live report | Synthetic data only |
| T03 geocoding | Provider-neutral port, permanent local cache and offline fallback aeef520 | Actual provider/storage/account/budget Q-34 |
| T04 history/repeat | Exact timestamp/ID pagination a046c1c; hub reprice/repeat and lost-reply recovery9f8f4f7/6d63369 | Real prices remain pending |
| T05 eligibility | Address-derived zone/evidence, geometry/ZIP fees/minimums and send guards5ec19d5 | Actual areas/fees Q-06; geocoder Q-34 |
| T06 caller ID | Durable inbox, scoped screen pop and live simulator c7e0ed2/c3cddc9 | Hardware/provider Q-12 |
| T07 shifts | Durable clock-in/availability, own/manage roster983e0d9/25ec3b7 | Bank declaration alone never moves cash; not payroll |
| T08 dispatch | Atomic grouped runs, scoped board, failed-stop report/manager retry/cancel; fe0a209/07618f3/b559bdb and T08d live report | Zone view satisfies map/zone option; no inferred refunds |
| T09 driver app | Own run/stops/navigation/delivery/return4f34652; shared cash/recovery3769498 | Reachable hub required; off-site transport ADR-0008 |
| T10 settlement | Shared ledger66b963e, cash capturee00b05a, settlementf09619e, internal card factsd391e2c, payouts2387844, API3e2f734, UI/live3769498 | Actual provider capture/refunds and counter checkout remain M6 |
| T11 import | Blocked | Actual export format/sample M0-T06; import H-DATA |
| T12 simulation | Three-driver/18-order operational simulation b588c6b, extended financial close guards; balanced cash simulation in T10 | Full provider/rush simulation remains M6/M10 |

## Verification

Full ship gate3769498 passed24 check tasks,33 test tasks,18/18 boundary probes, format and secret scan. Relevant tests: contracts46/domain396/database157/API189/POS262/driver24/UI90/payments23/realtime7/E2E guards5. Scaffold tests in future milestones are not implementation evidence.

Live installed-Edge cash pass2026-11-08T22:59:09.874Z used POS1024×768 and driver390×844 against one clean real hub. Collection and tip payout each committed before a deliberately lost reply; reload retried identical saved keys/bodies. Bank2000, customer cash1899, hand-in3399, full card-tip payout3500 and explained shortage500 ended with drawer7899 from10000 opening, zero driver cash and zero tip liability. Manager confirmed receipts/cash, settled, then clocked out. Screenshots inspected; no browser errors. See M5-T10-verification.md for exact fixture, tests, independent review fixes and limits. No actual provider was used.

Independent reviews across M5 found timestamp pagination, privacy, modal shortcut, atomicity and recovery defects. Each was fixed with a regression before shipping. Latest cash review reproduced and fixed legacy UUID receipt replay, post-ack storage ordering and change-instruction loss on transient refresh. Lead integrated and committed all work; helpers made no commits.

## Invariants and limits

- Integer cents; hub alone prices. Delivery never infers payment, failure never infers refund, bank declaration never issues cash. Real captured facts alone update paid state through immutable order events and the shared journal.
- Current permissions precede cached/durable cash replay. Order/payment/ledger/receipt/outbox commit atomically; uncertain UI commands retain the original key.
- Tip payouts allocate confirmed earned sources once and stay separate from cash hand-in. Shortage never automatically reduces tips or wages. Company trucks mean no invented mileage reimbursement. Settlement blocks active runs/unpaid work/tips.
- Driver contact access ends on return/resolution. Money notifications contain identifiers only; monetary reads reauthorize. Denied/session-ended screens clear.
- Actual geocoder/phone, physical printers/drawer kick, off-site transport, real import, actual card provider/refunds/payroll and shop rollout remain unverified.
- Successful latest synthetic fixture returned/closed/cancelled unused work by events; history retained. Earlier selector-failure fixture remains synthetic with unfunded shifts/unassigned orders and one opening drawer (see T10 report).
- Dev migrations through0815 applied; normal loc_main hub restored. Inventory/stop stale hubs before realtime tests. Hardening/DebugReview remains M10/M11.

## Continue

M5-T10 prerequisite is satisfied. Complete remaining M6 payment/ledger specs and provider-neutral contract tests next. Actual provider setup/live keys, spending, real pricing, destructive imports and shop actions retain their gates. Existing owner inputs: Q-06 areas/fees, Q-12 phone, Q-34 geocoder, M0-T06 export and Q-08 physical printer inventory. No new decision is needed for approved delivery cash.
