# M3 acceptance self-review — 2026-11-07

**Status: M3 closed by self-review, with the carry-forwards below.** M3-T15 shipped
as `138f768` after the full gate and live browser checks; M3-T16 demo is `b717530`.
This report separates current evidence from the previous lead's recorded live checks.
No owner milestone sign-off is requested.

## Exit criterion

> Two terminals create, view, revise and retrieve orders simultaneously with no
> lost changes, wrong totals or duplicates. First meaningful working POS.

| Requirement | Evidence | Assessment |
|---|---|---|
| Create, revise and retrieve | API order tests against isolated PostgreSQL; order-store append-only tests, expected-revision conflicts, event projections; POS order-entry and board tests | Automated coverage passes; earlier live evidence in PROGRESS session 3 |
| Same prices everywhere | Hub-only pricing, forbidden-client-import boundary probe; 492 golden fixtures plus runner tests; owner example 1 $34.29 + $3.34 = $37.63 checked live in session 3 | Met for implemented menu/configuration; pending policy remains placeholder |
| Two terminals stay in sync | Authenticated realtime tests and session 3 two-terminal board walkthrough, with old hub process stopped | Recorded evidence exists; no fresh physical two-PC timing run this session |
| No lost/duplicated changes on retry | API idempotency + database outbox tests; terminal queue/replay tests; session 3 hub kill/restart drill observed revisions 1–5 and one display number | Met for tested flows; full rush/fault coverage remains M10 |
| Keyboard workflow | M3-T15 DOM tests, shell handoff tests, reviewer regressions and live 1024×768 check | Met for the M3 shortcut scope; Ctrl+P remains M6 |

## Task disposition

M3-T01–T08 and T10–T14 were completed before this session (see HANDOFF and
PROGRESS session 3). M3-T15 implements next-item quantity 1–99, focused-item Enter,
quantity handoff to options/builder, and isolation of background shortcuts.
M3-T16 demo is in [M3-demo.md](M3-demo.md).

Carry-forwards already recorded by the previous lead:

- **T09 deferred (Q-32):** no actual combos in the owner's menu. The engine supports
  combos; a counter combo builder waits for a named real deal.
- **Promised time moved from T10 to M4-T11.** Future orders can be accepted today;
  timed firing is M4-T10.
- **Ctrl+P waits for M6.** No payments, cash drawer flow, refunds, or card data were
  added to this milestone.

## Automated evidence

`pnpm check` passed during session 4 with database access: lint, strict typecheck,
tests and **18/18 dependency boundary probes**. The final ship gate passed after
reviewer fixes, including format and the secret scan. POS checks pass:
**139 POS tests**, up from 124 at the start of this session.

Relevant existing suites: API 67, database 34, pricing 117, golden fixture runner
494, domain 345, UI 75, admin 20, realtime 7, contracts 10, testing 42. Counts
are package test cases, not counts of physical browser scenarios. `tests/e2e`,
`tests/reliability`, KDS and hardware still contain scaffolds: their passing stub
tests are **not** evidence that those future subsystems work.

The eleven split-pizza builder examples assert the lines emitted by UI interactions;
their fake quote is not an independent price check. The golden fixtures separately
exercise the real engine; the session 3 browser walkthrough checked example 1 end
to end. Do not describe all eleven as real-browser end-to-end tests.

## Review and remaining verification

A read-only reviewer inspected the M3-T15 source/test diff. Two findings were
reproduced with failing tests and fixed by the lead: suppress browser Save/Reload
while background order commands are blocked, and preserve held keys in pizza notes.
Event/idempotency paths and hub-only pricing are unchanged.

Live session 4: in-app Chromium at 1024×768, separate localhost and 127.0.0.1
origins, one clean development hub. Order #7 used digit 2 and focused Enter for
one quantity-two bread-stick line: $16.98 + $1.66 = $18.64. Options received
quantity 3, the builder received quantity 2, and builder Ctrl+S/Escape did not
send/discard the underlying ticket. Order #8 reproduced the split-pizza example:
$34.29 + $3.34 = $37.63 and one free ranch.

Order #9 survived a hub outage and browser reload: one online line, one offline
line, three queued commands including submit/fire, restart and sign-in, then one
visible numbered order with two lines at $18.64 and an empty queue. No duplicate
event claim is inferred solely from that screen; automated idempotency tests cover it.
Owner Ready propagated to the cashier board without refresh in 137 ms. Cashier
Ready was denied by permission. The observer idle-locked before #8 was sent, so
its later retrieval is not realtime timing evidence. Sent-line removal/manager
cancel rely on session 3 evidence and current automated tests, not a repeat today.
Browser version was not captured; this was not a physical two-PC benchmark.

The initial browser connection issue was resolved by running host-accessible Vite
bound to 127.0.0.1. Firefox was unnecessary. Screenshots are local artifacts at
`logs/m3-shortcuts.png` and `logs/m3-replay.png`; both dev servers were stopped.

## Known limitations and next milestone

- The hub is the only pricer. Offline changes display “—” and no total until replay;
  this is deliberate, not an estimate. Queued means not yet delivered to the kitchen.
- Conflict handling rejects a stale revision with 409 and reloads for explicit
  reapplication; it is not an automatic event merge. Two terminals' queued edits can
  require staff resolution. The earlier ADR's general merge language is not a claim
  of automatic conflict resolution in M3.
- T-03: two API processes on one database can divide realtime outbox delivery.
  One clean dev hub is required; production single-instance/fan-out hardening is M10.
- Header printer, reader and internet indicators are placeholders until their
  subsystems exist. Touch-kit backlog: Tile shortcut prop and narrow header wrapping.
- No measured physical-terminal p95 for this session. Prior localhost API timings
  and socket tests do not prove the real shop hardware meets the latency budget.
- Two physical demo computers need trusted connectivity. The demo documents an
  already-authorized SSH tunnel and localhost Vite on B; plain LAN HTTP is not enough
  for secure-context browser APIs. The installer/cert work remains M10-T03.
- Owner decisions remain in OPEN_QUESTIONS: printer models/interfaces (Q-08), station
  routing (Q-16), ranch counts (Q-30), pricing/tax/discounts and delivery details.
  M4 schema and fake-printer work can proceed with explicit configurable defaults;
  model-specific hardware tests wait for the inventory.
- `docs/CassidysPOSDebugReview` remains untracked and untouched until M10.
