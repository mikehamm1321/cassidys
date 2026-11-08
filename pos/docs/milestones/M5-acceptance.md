# M5 operational acceptance self-review — 2026-11-08

**Available operational scope is verified; financial and external-integration tasks
remain gated.** This is a development checkpoint, not full live-shop acceptance.
No milestone sign-off is requested. T12 shipped b588c6b through the full gate.

**Later checkpoint:** Q-18/Q-35 answered; T08d failed-delivery workflow now verified
by red-first tests, independent review and real-hub Edge at20:40:01UTC. Backend
fe0a209/paper fix07618f3; see M5-T08d-verification.md. Current totals are
contracts39/domain393/database110/API180/POS261/driver22. Earlier counts below
remain evidence for the original checkpoint. Financial behavior is still gated.

## Blueprint coverage

| Task | Result and evidence | Remaining boundary |
|---|---|---|
| T01–T02 CRM and order attachment | Normalized phones, multiple addresses, inline lookup/edit, selected-contact snapshot, role/location isolation and durable save/attachment recovery; T02 live report | Synthetic data only |
| T03 geocoding | Provider-neutral port, permanent local cache and offline fallback, aeef520 | T03b provider/storage terms/account/budget Q-34 |
| T04 history/repeat | Exact PostgreSQL timestamp/ID pagination a046c1c; current hub-price comparison, confirmed repeat9f8f4f7/6d63369; live lost-reply/reload recovery | History/reprice needs hub; real prices remain pending |
| T05 delivery eligibility | Address-derived zone/evidence, geometry/ZIP fees/minimums, unpriceable draft preservation and send guards; software5ec19d5 | Q-06 actual zones/fees/minimums; Q-34 actual geocoder |
| T06 caller ID | Durable deduplicated inbox and permission-scoped screen pop c7e0ed2/c3cddc9; live simulator and modal shortcut recovery | T06c phone hardware/provider Q-12 |
| T07 driver shifts | Explicit integer-cent bank declaration, own/manage roster, durable commands983e0d9/25ec3b7; live retry | Declaration is not cash movement, wages or settlement |
| T08 grouped dispatch | Atomic order writer5d9bc49, run store d30c013, scoped API29ae129, board4316573; T08d failure/report/manager retry/cancel now verified | Zone view fulfills map/zone option; no payment mutation |
| T09 driver app | Mobile operational app4f34652, own run/stops, explicit navigation/delivery/return, durable ID-only commands; live390×844 | T09b cash collection H-PAY; off-site transport ADR-0008 |
| T10 settlement | Foundation/review next | Q-18 answered; concrete ledger implementation still requires H-PAY review |
| T11 SP1 import | Blocked, not implemented | M0-T06 export format/sample; actual import H-DATA |
| T12 simulation | b588c6b:8-hour/three-driver/18-order/six-run API/Postgres simulation; assignment race, restart replay, session expiry, exact events/quotes/banks | Operational shift only; financial balancing waits T10/M6 |

Checkpoint A's order-entry → kitchen → delivery path works with synthetic data and
placeholder menu, without payments. The full delivery operation cannot be accepted
for the shop until settlement, physical hardware and configured
service area are resolved. M6 explicitly lists M5-T10 as a prerequisite; do not
silently change milestone order to bypass this gate.

## Verification and review

Latest full gate:24 check tasks,32 test tasks,18/18 boundary probes, format and
secret scan passed. Relevant counts: contracts38, domain393, database102, API179,
POS257, driver18, KDS20, realtime7, browser guards5. Pricing remains117 plus494
fixture-runner cases (492 fixtures,134 owner-verified). Scaffold tests in future
milestones are not implementation evidence.

The reusable installed-Edge runners use fresh profiles and loopback-only requests.
Stale hubs were stopped before each realtime run. Latest dispatch live check passed
14:25:50UTC; mobile extension passed14:43:15UTC, also rerunning dispatch setup and
departure recovery. Screenshots were inspected; no browser errors. See individual
T02/T04/T05/T06/T07/T08/T09/T12 verification reports for earlier counts and limits.
No browser verification is claimed for actual geocoding, telephone hardware,
physical printers, on-road phones, payment or settlement.

Narrow read-only reviews found meaningful defects and led to regression-first fixes:
timestamp cursor precision, repeat intent recovery, contact projection privacy,
modal shortcut leakage, realtime subscription gaps, late denied reads, grouped-run
atomicity/read consistency and contact cleanup despite local storage failures.
T12 review strengthened replay/session checks across service reconstruction.
Lead integrated every change and committed it; no helper made commits.
Independent final disposition review approved this operational checkpoint with no
material corrections; it did not rerun validation or authorize a human-gated action.

## Invariants and operational limits

- Hub alone prices; integer cents and original quotes/payment states survive dispatch.
  Driver delivery never claims payment. No card data or Stripe changes were added.
- Order/run/shift changes retain events, expected versions and durable keys. Active
  assignments are constrained in PostgreSQL. Partial groups roll back together.
- Auth scopes location, staff, device and current permissions; drivers lose customer
  access on return or stop resolution. Pending commands contain IDs/versions and
  operational reasons, without copied customer profiles.
- Dispatch planning needs the hub; uncertain changes remain visibly pending and
  retry identically. The mobile app currently requires a reachable local hub; no
  insecure public hub exposure or cloud provider was added.
- Maps links are explicit user actions, not background address lookup. Live checks
  inspect the href without allowing external requests. Q-34 still gates geocoding.
- Failed-delivery return/cancel cannot be invented from existing transitions. An
  unresolved stop blocks normal return and stays visible for dispatch attention.
- Full Friday-rush/physical interruption drills, single-instance outbox protection,
  deployment, backups and broader hardening remain M10/M11. DebugReview untouched.

## Resume point and owner inputs

Next dependency is M5-T10 settlement, alongside T09b payment recording. Q-18's
bank, company-vehicle and cash-settlement answers are recorded. Prepare the concrete
payment/ledger design and implementation review required by H-PAY. Do not merge
payment behavior or activate rates without the relevant approval. Q-35's approved
retry/cancel workflow is now implemented and verified.

Other branches can resume when inputs arrive: Q-06 service area/prices, Q-12 phone
stack, Q-34 permitted geocoder, M0-T06 synthetic/anonymized export format, and Q-08
physical printer inventory. Real imports/shop operations/spending remain gated.

All synthetic browser runs returned, shifts closed and unused orders cancelled via
events; delivered unpaid fixtures and history retained. The normal hub is restored
to loc_main; POS5173 and driver5177 are development servers. Inventory processes
before reusing them. Migrations through2026110808 are applied to cassidys_dev.
