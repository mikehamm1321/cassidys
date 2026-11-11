# TASK CARD w5: M8-T10a loyalty points ledger (earn, adjust, see; no redemption yet)

Worker id: `w5` · Worktree: `C:\Dev\cassidys-wt\w5` · Migration: `2026111014_loyalty_points.ts`

## Objective

Customers who agreed to it earn points on completed orders. Staff see a customer's balance
and history; a manager can correct it with a reason. BLUEPRINT M8-T10: "Specify
owner-approved earning/redemption rules, then test immutable balances, refunds/replay and
consent; no invented discount policy."

**Redemption is not in this card.** Turning points into a discount touches pricing and
payment; the lead builds that once the owner gives the rules. Build the ledger so
redemption can be added as one more entry kind.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/BLUEPRINT.md` (search `M8-T10`, `Loyalty`), `docs/OPEN_QUESTIONS.md` (search
  `loyalty`, `consent`, `Q-52`)
- `.claude/skills/pizza-pos-domain/SKILL.md`
- Customers and privacy today: `packages/contracts/src/customer*.ts`,
  `packages/database/src/customers/` (especially `privacy.ts`: erasure and export),
  `apps/api/src/routes/customers.ts`, `apps/admin/src/components/CustomersTab.tsx`; how an
  order reaches COMPLETED and how refunds are recorded (read only): the order events in
  `packages/database/src/orders/`, `packages/contracts/src/tender-refund.ts`

## You own (the lead already placed empty seams; fill them, do not re-register them)

- `packages/database/migrations/2026111014_loyalty_points.ts` (new)
- `packages/contracts/src/loyalty.ts`, `packages/domain/src/loyalty/**`,
  `packages/database/src/customers/loyalty.ts`, `apps/api/src/routes/loyalty.ts`,
  `apps/admin/src/components/LoyaltyTab.tsx`, `apps/admin/src/api/loyalty.ts` (new), tests
- `packages/database/src/schema.ts`: your table types at the end of `Database` (you are the
  only worker editing this file in this wave)
- In `packages/database/src/customers/privacy.ts`: only the lines needed so erasure and
  export cover loyalty rows

## Build

1. **Settings** (`locations.settings.loyalty`): `enabled` (default **false**),
   `pointsPerDollar` (default 1, whole points per whole dollar of the order's subtotal after
   discounts, before tax, fees and tips; integer math only). A manager changes them through
   your route, audited. Nothing is earned while it is off.
2. **Consent**: a customer earns only after joining (a recorded yes: who recorded it, when).
   Leaving stops earning and keeps the history until the customer is erased.
3. **Ledger**: append-only entries (EARN, REVERSE, ADJUST), each tied to its cause (order
   id, refund id, or the manager and reason). The balance is the sum; nothing is ever
   updated or deleted (use the project's `forbid_mutation` trigger). The database refuses a
   second EARN for the same order and a second REVERSE for the same refund.
4. **Earning**: an idempotent function "settle points for this order" that the hub can call
   more than once: for a COMPLETED order with a joined customer it writes the EARN once.
   Expose it as a manager route (`POST /v1/loyalty/orders/:id/settle`) and a sweep that
   settles recently completed orders; do **not** hook into order or payment code. A recorded
   refund takes back points in proportion (round toward the customer keeping fewer points;
   the balance may not go below zero through a reversal: clamp and record the clamp).
5. **Routes**: balance and history for a customer (the right that reads customers), join and
   leave (the right that edits customers), adjust with a reason (a manager right already
   used for customer privacy or reports; no new permission), settings.
6. **Admin tab** (`LoyaltyTab`): settings, find a customer, balance, history, adjust.

Out of scope: redemption, tiers, campaigns, messages, the POS screens, the storefront.

## Done when

- Tests: off by default earns nothing; not joined earns nothing; settle twice earns once
  (also under two concurrent calls); the exact points for several hand-worked orders
  including a discount and a refund of part; reversal clamps at zero; entries cannot be
  updated or deleted; a cashier cannot adjust; erasure removes the customer's rows and export
  lists them; the settings change is audited.
- A test proves orders, payments, the ledger of money and the daily close are unchanged by
  earning points.
- `node scripts/dev/check-pkg.mjs contracts domain database app-api app-admin` passes.
- Report written, with the questions the owner must answer before redemption.
