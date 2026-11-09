# AI phone ordering: hub integration (M7)

Status: M7-T01 implemented 2026-11-09. The rest of M7 is design until built. Read with
BLUEPRINT §11.2 and §11.4, ADR-0004 (the hub is the only pricer) and Q-12 (the phone
agent's stack; defaults: Claude + LiveKit + Twilio, orders still written to SelbySoft
XML until cutover).

## How the agent reaches the hub

Not decided yet. Either a cloud relay or a LAN-reachable endpoint, decided with
ADR-0008 (cloud) before the agent goes live. Everything below is hub-local and works
the same either way.

## Menu schema (M7-T01)

`GET /v1/integrations/ai/menu-schema` returns the published menu as the agent reads it
(contract `AiMenuSchemaSchema`, `packages/contracts/src/ai.ts`; builder `buildAiMenu`,
`packages/pricing/src/ai-menu.ts`).

- **Contents:** item names, category, kind, sizes with prices, choice groups
  (minSelect, maxSelect, default options), options with the actions and portions a
  caller may ask for, included toppings on specialty pizzas, availability, the allowed
  split styles, and plain rules the agent follows.
- **Scope:** items for the AI_PHONE channel only. Inactive items, categories and
  options are left out. Out-of-stock items stay listed with `available: false`, so the
  agent can say they are out.
- **Choices:** REMOVE is offered only where the choice keeps its minimum without that
  option. SUBSTITUTE is offered on topping choices only, with the included toppings it
  may replace (`replacesOptionIds`, honouring the substitution tier policy).
- **Agreement with the hub:** every action and portion the schema offers passes the
  hub's own validator: a test compares the line's errors with and without each offered
selection, on the Cassidy's menu and on a strict variant with mixed tiers,
  so an order built from the schema is never refused for an option the schema offered.
- **Prices:** for reading back only. The agent gets totals from the hub's quote before
  confirming with the caller.
- **Caching:** the response carries an ETag (`"ai-menu-v1-<menu version id>-<checksum>"`,
  so a republished menu always gets a new tag); with `If-None-Match` (strong, weak, a
  list or `*`) the hub answers 304 while the menu is unchanged.
- **Access:** open on the shop network, like `GET /v1/menu`. It holds published menu
  data only. Creating, changing and cancelling orders (M7-T03) need a scoped
  integration API key.
- **Aliases** are empty until M7-T02 adds the admin alias table.
