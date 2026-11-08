# M5-T08d failed-delivery verification

2026-11-08, lead self-review and independent file-scoped review.

Drivers can report a failed delivery with a required reason. Managers can authorize
a retry after confirming food is ready, or cancel fulfillment. Each stop must be
delivered or resolved before return. Successful stops and original attempt history
remain intact; retry can be assigned to another driver before the old run returns.
Prices/payment states stay unchanged; cancellation does not issue a refund.

## Evidence

- Backend fe0a209; scheduled-paper correction07618f3. Full gate24 check tasks,
  32 test tasks and18/18 boundary probes passed. Scoped contracts39/domain393,
  database110/API180, POS261/driver22 and browser guards5 pass with type/lint.
- Red tests preceded contracts, lifecycle, storage and UI changes. Tests exercise
  current permissions, strict reasons/readiness, SQL constraints, durable replay,
  races, rollback, paid cancellation, reassignment and frozen/private old reads.
- Reviewer findings fixed with red regressions: retry rerouted already-ready food;
  delayed morning-paper work rerouted after no-op edits/reassignment; terminal409
  plus storage cleanup failure retained stale contact data. Final backend/UI
  reviews approved. Live review strengthened stop-specific privacy assertions.
- Real hub + installed Edge passed2026-11-08T20:40:01.543Z (1024×768 dispatcher,
  390×844 driver). Dropped committed departure, delivery, failure-report and manager
  retry replies; reload/replay retained exact body/key. Confirmed failure blocks
  return, manager readiness/reason required, other-driver reassignment before old
  return, cancellation on the second attempt, old attempt frozen, old contact data
  absent, totals/UNPAID/bank unchanged and no browser page errors.
- Inspected failure-reason, manager-retry/cancel and mobile-resolved screenshots.
  Existing shared Sheet supplies focus/keyboard behavior; actions retain56px targets.
  Reused runner: smoke:delivery-failures, documented in tests/e2e/README.md.
- Scheduled paper tests compare durable kitchen content before changed routing;
  retry does not produce another morning ticket, while food corrections and
  cancellation still route. No physical printer claim is made.

## State and limits

Additive migration2026110808 applied to cassidys_dev. Synthetic runs returned,
shifts closed and unused orders cancelled through events; history retained. Normal
hub restored to loc_main; development POS5173/driver5177 available. Stop stale hubs
before any next realtime test. Local detailed evidence remains in logs/.

No real customers, money, payment provider, refund, printer hardware or shop hub
were touched. Q-35 is implemented; Q-18 is answered, with cash settlement next.
Payment review H-PAY and external-provider/import/hardware gates remain separate.
