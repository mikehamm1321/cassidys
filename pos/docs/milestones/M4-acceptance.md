# M4 acceptance self-review — 2026-11-07

**Software scope complete; physical printer acceptance remains blocked at T05/Q-08.**
T12 shipped `fcf384d` through the full gate. M5 can proceed because its prerequisites
are M3 and M4-T06, both complete. This is a development milestone review, not approval
to install at the shop. No milestone sign-off is requested.

## Exit evidence

| Requirement | Evidence | Assessment |
|---|---|---|
| Route multi-item work to all stations | PostgreSQL routing tests cover rule union, one ticket per station/revision, simultaneous fire, missing-route rollback and paper/KDS modes | Met in software; actual station map remains Q-16 |
| Audit reprints and reroutes | Print-manager HTTP/database tests cover actor, reason, permission, location scope and durable request replay; earlier live T08 test/retry/reprint recorded in PROGRESS | Met; UNKNOWN is never silently resent |
| No silent omissions during disconnect | Real loopback TCP tests cover pre-write disconnect/recovery/restart, ambiguous-write UNKNOWN, lease recovery, retries and alerts | Met for tested failures; raw TCP cannot prove exactly-once physical paper |
| KDS alongside/instead of paper | Station-scoped queues, versions, bump/recall, MODIFIED/cancelled work, all-day counts, keyboard/touch and two-station live check | Met; no physical bump-bar model tested |
| Scheduled paper and prep separation | Ten scheduler/estimate PostgreSQL cases include Friday morning sign-in, duplicate sign-ins/restart, changes/cancellation, local dates/DST, later same-day orders, due prep fire and routing recovery | One morning paper release; KDS starts at prep time with no second automatic paper copy |
| Promised times | Pure rule/replay tests; current active-order counting across stations; live matching POS ticket/board and KDS | Met with configurable development defaults, Q-33 still open for actual timing |
| Printer/paper alerts | Monotonic persisted observations, freshness, safe staff summary, failed/uncertain/disabled-printer job alerts, UI timeout/hub-loss tests and live paper-out/recovery | Met for supported simulated status; hardware compatibility still unverified |

## Task disposition and evidence

T01–T04 and T06–T12 are complete. T05 remains blocked for exact model/interface,
firmware/emulation and test-bench access. No printer addresses or real station
configuration were seeded. Software profiles are not a promise of model compatibility.

Key commits: schema `9b824a0`, layouts `21e5e60`, encoders `b6877f4`, TCP queue
`26d07f6`, Windows RAW/status `e90b565`, routing `245e02a`, receipts `4f44353`,
print manager `efe0c30`/`1e23310`, KDS `cb711f1`/`651128a`, scheduling `d5bbd6d`,
estimates `8dbd1df`, alerts `fcf384d`.

The final full gate passed lint, strict typecheck, tests, format and secret scan,
with 18/18 dependency boundary probes and four tooling tests. Relevant package
counts: database67, API92, POS154, KDS20, hardware40, printing42, domain353,
contracts10, UI75. Pricing remains117 plus494 fixture-runner cases (492 fixtures,
134 owner-verified). Scaffold suites in future applications/E2E/reliability are not
evidence that future milestones are implemented.

T12 live verification used one clean hub, Chromium at 1024×768 and a loopback-only
printer with the real status reader/spooler. Paper-out displayed in the header and
manager, failed safely twice without receiving any print bytes, then a reasoned
retry sent the same job on attempt3 (358 bytes). A prior UNKNOWN fixture stayed
visible. The page had no horizontal overflow. Local screenshots:
`logs/m4-printer-alert.png`, `logs/m4-printer-recovery.png`. The bench and hub were
stopped; normal bench cleanup disabled only its own printer and retained history.

Earlier live evidence is recorded in PROGRESS: two-station KDS bump/recall/changes;
scheduled board order #11; order #12 with matching 5:43 p.m. POS/KDS promise.
Synthetic orders were cancelled and stations disabled. These are development browser
checks, not physical terminal/printer benchmarks. Repeat the printer check using
the committed `services/hardware/src/dev-bench.ts`, not a regenerated scratch tool.

## Self-review and carry-forwards

- Durable command/event keys, location scope, order-before-ticket locks and optimistic
  revisions protect routing and KDS concurrency. Money remains integer cents and hub
  priced. Kitchen snapshots are price-free. No payments, drawer or card data added.
- T12 review found queued jobs on disabled printers could escape explicit attention;
  a failing regression test preceded the fix. Unobserved/stale/Windows queue-ready
  status never falsely turns green. Status polling is not physical paper confirmation.
- UNKNOWN originals remain visible even after an explicit copy. An audited
  reconciliation/acknowledgement workflow must be addressed in operational hardening
  before shop deployment. No uncertain history was deleted to clear test warnings.
- Scheduler routing failures retain durable retries/dead-letter evidence and appear
  on the future board. A general manager dead-letter recovery UI remains M6/M10;
  do not treat dead-letter as successful kitchen delivery.
- Q-08 physical models and Q-16 routing must be resolved before real kitchen use.
  Q-33 prep lead/type bases/load allowance remain development placeholders. The
  owner's morning-paper/sign-in choices are settled and recorded in OPEN_QUESTIONS.
- T-03 single-hub realtime limitation, service packaging, trusted LAN connectivity,
  printer firmware/status confirmation, full Friday-rush and physical interruption
  drills remain M10/M11. Receipt tender/ledger issuance is M6/H-PAY.
- Existing narrow-header wrapping/truncated screen title remains a touch-kit backlog
  item; the printer fault itself has a full readable banner.
- `docs/CassidysPOSDebugReview` remains untouched and untracked until M10.

Next: M5-T01 customer schema/normalization with synthetic data only. Real customer
imports remain H-DATA and M5-T11. No geocoding service purchase or live integration
is authorized by this milestone review.
