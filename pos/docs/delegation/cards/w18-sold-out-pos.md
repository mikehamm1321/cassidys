TASK CARD w18: one-tap "sold out" for an item, POS screen (M8-T08b)
Tier: 3 Sonnet (a screen that follows neighbouring POS sheets; no money, no personal data)
Worktree: C:\Dev\cassidys-wt\w18 Base commit: the commit that placed the seams (see PROGRESS)
Read `docs/delegation/WORKER_BRIEF.md` first.

Objective: on the POS order screen staff can mark an item sold out, and bring it back, without
leaving the order they are taking. The hub does the work (w17); you build the screen against
this frozen contract (`packages/contracts/src/item-availability.ts`):
`POST /v1/menu/items/:itemId/availability`, header `idempotency-key`, body `{ available }`,
answers `{ itemId, available, menuVersionId, version, changed }`; errors 403 (no right),
404 `ITEM_NOT_FOUND`, 409 `MENU_NOT_PUBLISHED`. The hub is not built in your worktree: test
against a mocked fetch, as neighbouring POS tests do.

Behaviour:
- A "Sold out" action reachable from an item on the menu grid without adding it to the order
  (follow how a neighbouring sheet is opened; if the grid has no secondary action yet, add a
  small "86" entry in the order screen's actions that lists items by category). One
  confirmation step that names the item: "Mark Combination sold out? It stops being offered
  here, on the phone line and on the website." Then one tap.
- Sold-out items stay visible, greyed, labelled "Sold out", and cannot be added. The same
  place offers "Back in stock".
- The POS already reloads the menu on the realtime menu event: do not add a second
  mechanism; after a 200 show the result from the answer and let the event do the rest.
- Offline or an error: say so in plain words and change nothing on screen. It is not queued
  in the outbox (a stale 86 sent hours later would be wrong).
- Shown only to staff whose permissions include `MENU_PUBLISH` (owners and managers, Q-64);
  the hub enforces it anyway. A cashier does not see the action at all.
- Touch targets 48 px or more, keyboard reachable, no colour-only state
  (`.agents/skills/cassidys-ui-review`).

You own: new files under `apps/pos/src/order/` for the sheet, the smallest edit to the menu
grid or `OrderActions.tsx` that opens it, one function in the POS api client, tests under
`apps/pos/test/`. Do not touch: contracts, the hub, payments, the outbox, sign-in.

Done when: component tests cover mark, bring back, no right, hub refusal, offline; and
`check-pkg app-pos` passes. Report as the brief says (300 words).
