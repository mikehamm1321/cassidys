---
name: pizza-pos-domain
description: >-
  Business rules for Cassidy's Pizza POS: menu and modifier model (sizes,
  crusts, half-and-half toppings), cart and order lifecycle, order types,
  pricing, discounts, tax, voids, cash drawer and end-of-day reports. Use
  whenever building or changing the menu, ordering screens, cart, pricing,
  discounts, tax, order statuses, staff permissions, or sales reports.
---

# Pizza POS domain rules for Cassidy's

Menu, prices and tax rates are **data**, editable by the owner, never
hard-coded in components. Exact prices, rates and policies below marked
*(confirm)* need the owner's answer before go-live. They map to `Q-xx` items in
`docs/OPEN_QUESTIONS.md`. The full pricing spec (order of operations, portions,
half-and-half, combos, coupons, tax) is `docs/BLUEPRINT.md` §9. All pricing
runs through `packages/pricing`, never in a client.

## Menu model

- `Category` → `Item` → `Size` (each size has its own base price).
- `ModifierGroup` attached to an item, with `minSelect` / `maxSelect`, a default
  selection, and per-size prices. Examples: Crust (pick exactly 1), Sauce
  (exactly 1, default Red), Toppings (0–n), Bake (well done / light).
- **Pizza toppings have a placement**: `WHOLE`, `LEFT`, `RIGHT`. A half topping
  is priced at the half price for that size *(confirm: half price or full
  price)*. "Extra" and "Light" are amount levels on the same topping.
- **Removals** of default ingredients (`NO ONION`) are first-class modifiers
  with price 0, so they print and report correctly.
- Combos/specials (e.g. "2 large 1-topping + 2-liter") are a `Combo` with slots
  that each accept items from a category, priced as a bundle.
- Items can be 86'd (out of stock) for the day from the terminal; 86'd items
  show greyed out and can't be added.

## Order lifecycle

Fulfillment and payment are **separate state machines**, enforced server-side
(full diagrams in `docs/BLUEPRINT.md` §8.3–8.5):
- Fulfillment: `DRAFT` → `ACCEPTED` → `IN_PRODUCTION` → `READY` →
  `PICKED_UP` / `SERVED` / `OUT_FOR_DELIVERY` → `DELIVERED` → `COMPLETED`;
  or `CANCELLED`.
- Payment (derived from captured payments − refunds, never set by a client or
  the AI): `UNPAID` → `PARTIALLY_PAID` → `PAID` → `PARTIALLY_REFUNDED` /
  `REFUNDED`; side states `COMPED`, `DISPUTED`.
- `COMPLETED` needs fulfillment done **and** payment `PAID` or `COMPED`.

- Order types: `PICKUP`, `DELIVERY` (needs customer name, phone, address,
  delivery fee), `DINE_IN` (table number), `PHONE` (becomes pickup or delivery).
- Look up repeat customers by phone number; prefill address and last order.
- An order can be paid before or after it's sent to the kitchen. A check
  can be split by item or evenly; split totals must sum exactly to the total.

## Pricing and money

- All amounts are **integer cents**. Line total = (size price + modifier
  prices) × quantity. Never use floats.
- Price calculation lives in **one pure shared module** used by the cart,
  receipts, kitchen-change detection and reports.
- Discounts: percent or fixed amount, on a line or the whole order, optional
  coupon code. Discounts over a threshold need a manager PIN *(confirm)*.
- Delivery fee is its own line, not a menu item.

## Tax

- Tax rate(s) come from config *(confirm the local prepared-food rate)*.
- Whether the delivery fee and tips are taxable is a config flag per
  jurisdiction *(confirm)*. Tips are never taxed as sales.
- Current placeholder implementation: compute each tax category's post-discount
  taxable base, round half-up once per category per order, and store the rates used.
  See MENU_PRICING_SPEC section 10. Q-01/accountant confirmation and H-MONEY-POLICY
  remain open; this description does not approve a real tax policy.

## Staff and permissions

- Staff sign in with a 4–6 digit PIN. Roles: `CASHIER`, `DRIVER`, `MANAGER`,
  `OWNER`.
- Manager PIN required for: voiding a sent item, refunds, discounts over the
  limit, price overrides, and editing a closed order.
- "No sale" is available directly to cashiers, managers and the owner (Q-55,
  M6-T11); cooks and drivers need a cashier's or manager's PIN for one opening.
- Every sensitive action is logged with staff ID, time and reason.

## Cash and end of day

- Starting floats and counted register closes still need the owner's Q-40 answer.
  Driver bank/settlement counts follow the separately approved DRIVER_SETTLEMENT spec.
- End-of-day (Z) report: gross sales, discounts, voids, refunds, tax
  collected, tips by staff, sales by category, cash vs card, order counts by
  type, and average ticket. Under ADR-0014 the Credit total is compared with
  the standalone Echelon terminal batch; Cash and Online stay separate.
  Stripe's reader integration is switched off; it is not the shop's close workflow.
