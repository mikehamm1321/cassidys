# M5-T04 history and repeat — acceptance self-review

2026-11-08. T04a a046c1c; T04b1 9f8f4f7; T04b2 final ship follows this report.

History is scoped to the selected customer and location, with submitted/canceled
orders and exact PostgreSQL timestamp/ID pagination. Shared phone numbers do not
combine histories. The timestamp cursor defect was reproduced for differing
projection/snapshot timestamps and adjacent microseconds before correction.

The cashier opens Order history from the customer on the ticket, selects the last
eligible order or an older one, and reviews prices before confirming. The hub
rebuilds the meal on its current menu and supplies all prices/differences; previous
discounts are not copied. Current contacts, fulfillment and time remain on the new
draft. Unavailable selections block repeat. Confirmation uses one audited order
event with revision and idempotency key; stale/forged previews cannot apply.

## Evidence

- PostgreSQL/API143, domain374 and contracts14 passed at the T04b1 full gate.
  Cases cover scoped history, pagination, permissions, changed source/target/menu,
  unavailable modifiers, split selections/notes, forged/mixed events and concurrent
  confirmation/idempotent replay.
- POS197 tests include exact cursor transport, loading/error/empty/canceled states,
  before/current comparison, unavailable selections, notes, nonempty/pending draft
  guards, rejected-preview refresh, session/revision changes and double confirmation.
  Shared memory/IndexedDB tests cover atomic request/cart persistence and guarded
  acknowledgement. Reload and live-send/drain races were reproduced red and fixed.
- Independent read-only reviewer approved backend/recovery and UI after corrections;
  lead owns integration. Cards: m5-repeat-confirmation-review and m5-history-ui-review
  in ignored .agent-drafts. No helper commits or external service calls.
- Installed Edge via committed Playwright Core runner,1024×768, fresh profile and
  localhost-only requests. One fresh hub after stale-process cleanup. Additive
  migrations2026110802/03 applied to cassidys_dev. Initial run11:02:04–11:02:29UTC
  and expanded screenshot run11:03:50–11:04:15UTC passed. A duplicate variant label
  found during screenshot review received a failing regression and correction.
  Final corrected-label run11:05:47–11:06:12UTC passed; scrolled screenshot reviewed.
- Real hub synthetic source: two breadsticks with100c manual discount, submitted
  but never fired. Preview showed17.54 previous /18.64 current and+1.10 difference
  (discount plus placeholder tax effect). Draft remained unchanged before confirmation.
- Dropped a successful real repeat response, reloaded and replayed the same body/key.
  Target advanced exactly once, stayed DRAFT/UNPAID, kept customer/contact/fulfillment,
  and matched the hub preview. Source remained unchanged. Both test orders were then
  cancelled through events; records retained. No payments, actual printer, real data
  import or menu-policy changes.
- Reviewed list, comparison, scrolled meal/note and final ticket screenshots. Touch
  confirmation >=56px. Existing Sheet supplies keyboard/focus isolation. Evidence:
  logs/customer-browser-report.json and customer-history-*.png; reproduce with
  `pnpm --filter @cassidys/test-e2e smoke:customers` (tests/e2e/README.md).

## Limits and next work

This is development acceptance with placeholder prices; Q-06/Q-26–Q-31 remain owner
policy gates. History requires the hub; current local ordering remains available
offline. A repeat rejected during later queue replay uses existing stuck-order
recovery and cannot silently send dependent actions. The pre-existing uncertain
printer warning in screenshots belongs to retained M4 fixture history, not these
orders; physical compatibility remains Q-08. No actual geocoder/provider activation
(Q-34). Next: M5-T05 delivery-zone matching/quote foundation with synthetic geometry
and existing placeholder fees, keeping real service area/pricing behind Q-06.
