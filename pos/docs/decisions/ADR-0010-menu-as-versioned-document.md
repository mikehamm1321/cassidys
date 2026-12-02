# ADR-0010: The menu is authored and published as a versioned JSON document

- **Status:** Accepted
- **Date:** 2026-11-07
- **Related tasks:** M2-T01, M2-T15, M2-T16, M0-T04, M7-T01

## Context
BLUEPRINT §10 lists 13 relational tables for group B (categories, items, variants,
modifier groups, modifiers, rules, price books, combos, slots, coupons, tax categories)
and says the 73-table model is a target that design reviews may consolidate. What the
system needs from the menu is: one validated structure consumed whole by the pricing
engine (pure, ADR-0004), served whole to every terminal and the storefront, exported as a
machine-readable schema to the AI agent, imported from the owner's CSV kit, edited in the
admin UI, and frozen as an immutable version that every order references. A pizzeria menu
is a few hundred kilobytes at most and is read far more than written.

## Decision
- `packages/contracts/src/menu.ts` defines `MenuDocumentSchema` (Zod): tax categories,
  categories, items with size variants, modifier groups, modifiers with per-size prices,
  specialty recipes, combos with slots, coupons, time-based price rules, hours, delivery
  zones and the pricing **policies** that answer Q-02…Q-07. Cross-reference integrity
  (every id resolves, ids unique, type-specific coupon fields) is enforced in the schema.
- The database stores exactly two things: `menu_drafts` (one editable document per
  location) and `menu_versions` (append-only, immutable published documents with a
  monotonically increasing `version` per location and a checksum).
- Publishing = validate the draft → insert a new `menu_versions` row. Orders record
  `menu_version_id` and still snapshot names and prices on their lines (§4 principle 8).
- Reports that need per-item facts read order-line snapshots, not the menu tables.

## Alternatives considered
- **Full relational decomposition (13 tables):** more migrations and joins, a second
  validation layer, and the published snapshot would still have to be assembled into one
  document for the engine and clients. Rejected for now; nothing prevents materializing
  relational views later if reporting needs them.
- **Relational draft + JSON published snapshot:** keeps an editor-friendly draft model but
  doubles the schema surface. Rejected; the admin editor edits the document through the
  same schema the engine consumes, so what you preview is what gets priced.

## Consequences
- Good: one schema is the single source of truth for import, admin, engine, API and the
  AI menu endpoint; versioning and rollback are row copies; the engine stays pure.
- Bad: concurrent admin edits to one draft need optimistic concurrency (draft `revision`
  column, 409 on mismatch); large menus make each publish a full-document write (fine at
  pizzeria scale, noted for M12 multi-location templates).
- Follow-ups: M2-T15 serves the latest published document; M2-T16 edits the draft;
  M0-T04 imports the CSV kit into a draft; M7-T01 derives the AI schema from it.
