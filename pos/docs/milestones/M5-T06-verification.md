# M5-T06 caller-ID software verification

T06a backend shipped c7e0ed2. T06b POS verification complete; actual phone
integration T06c remains blocked on Q-12 and H-PROD/H-SPEND.

- Durable location/source ID deduplication, simultaneous retry, restart recovery,
  notification rollback and recent-list truncation tested against isolated PostgreSQL.
- HTTP tests verify formatted phone normalization, exact shared matches, current
  CRM values, foreign-location exclusion, permissions, durable source replay and
  simulator absence in production. Current role reads replace the previous60s cache.
- POS tests cover explicit review/confirmation, event/idempotency handoff, unknown
  caller separation from a previous guest, local expiry, stale replies, sign-out,
  modal shortcuts, subscription startup gaps and denied-read privacy.
- Independent review found shortcut leakage, subscription startup race and cached
  PII after denial. All received failing regressions before fixes. A follow-up
  Escape-before403 race also reproduced and was fixed. Final review approved.
- Guarded installed Edge1024×768 run passed2026-11-08T12:49:28.421Z against one clean
  development hub. Real opaque WebSocket notification, duplicate source call,
  uninterrupted pizza builder, two shared-number choices, explicit confirmation,
  retained cart/quote and reload recovery passed. Screenshots inspected under
  logs/customer-caller-*.png. Final repeat passed2026-11-08T12:53:06.518Z, including
  digits/Ctrl+S/F1 isolation inside the real dialog. POS226/realtime7/E2E3 tests,
  typechecks and lint pass; full ship gate records final integration.
- Follow-up during T07: new-order F6 could still create a ticket behind the global
  dialog. A shell regression reproduced the unwanted create; the order-type guard
  now blocks its shortcuts too. Live repeat passed2026-11-08T13:07:54.001Z with
  F6/F9/F10 on the new-order caller dialog and all prior flows. POS227 tests pass.

All fixtures are synthetic. Draft/history fixture orders are cancelled via events;
customer/call history is retained. No phone service, audio, payments or real hardware
was used. Migration2026110805 is applied to cassidys_dev. The existing unrelated
uncertain print-job warning remains unchanged. Real phone stack/lines are Q-12;
delivery geography/pricing and geocoder remain Q-06/Q-34. No owner sign-off is needed
for this software slice; real integration remains gated.
