TASK CARD w17: one-tap "sold out" for an item, hub side (M8-T08b)
Tier: 4 Opus (it publishes a menu version, which reaches pricing, the kitchen and the website)
Worktree: C:\Dev\cassidys-wt\w17 Base commit: the commit that placed the seams (see PROGRESS)
Read `docs/delegation/WORKER_BRIEF.md` first.

Objective: staff tap one button on the POS and an item is sold out everywhere within seconds
(POS, AI phone menu, website), and tap again to bring it back. Today that takes the menu
editor's "Out of stock (86'd today)" switch and Publish, which also publishes whatever else
is in the draft. You build the hub route, the store function and the audit; w18 builds the
screen against the contract below.

Contract (frozen; the lead placed it in `packages/contracts/src/item-availability.ts`):
- `POST /v1/menu/items/:itemId/availability`, header `idempotency-key`, body
  `{ available: boolean }` (strict). Permission `ORDER_EDIT` (the lead's decision, Q-64: the
  same right that pauses the website; do not add or change permissions).
- 200 `{ itemId, available, menuVersionId, version, changed }`. Already in that state:
  `changed: false`, no new version, no audit row.
- 404 `ITEM_NOT_FOUND` (not in the published menu), 409 `MENU_NOT_PUBLISHED`.

Rules you must hold, each with a test:
1. The new version is the **latest published** document with only that item's `available`
   changed. Unpublished edits in the draft are never published by this route.
2. The same flag is also set on that item in the draft (if the item is there), so the next
   Publish from the editor does not silently undo it. Nothing else in the draft changes.
3. One transaction; two taps at once (same or different items) leave a consistent chain of
   versions with both changes (lock as `MenuStore.publish` does; read how it numbers versions).
4. Audit row `MENU_ITEM_AVAILABILITY` with actor, device, item id, from, to, new version id.
   No audit and no version on a no-op.
5. Everything that follows a publish today still follows (realtime menu event, the website
   push on the next intake pass): reuse the publish path's outbox write, do not copy it.
6. An item 86'd this way refuses new lines exactly as an editor 86 does (existing R-03 rule).

Read first: `packages/database/src/menu/store.ts` (`publish`, `saveDraft`),
`apps/api/src/routes/admin-menu.ts` (publish route, its audit), `apps/api/src/routes/online-ordering.ts`
(a small staff route with audit and idempotency), skills `pizza-pos-domain`, `local-first-pos`.

You own: `packages/database/src/menu/availability.ts` (stub exists),
`apps/api/src/routes/item-availability.ts` (stub exists, registered), their tests
`packages/database/test/menu-availability.test.ts`, `apps/api/test/item-availability-pg.test.ts`.
You may add one method call into `packages/database/src/menu/store.ts` only if the publish
internals cannot be reused otherwise; say so in the report.
Do not touch: contracts, migrations (none needed; if you think one is, stop and report),
auth, permissions, pricing, orders, the POS.

Done when: the six rules are tested; `check-pkg database app-api` passes with
`TEST_DATABASE_SUFFIX=w17`. Report as the brief says (300 words).
