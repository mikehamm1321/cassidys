# ADR-0018: The AI phone agent reaches the hub through the hosted ordering service

- **Status:** Accepted (owner, 2026-11-16: "go with your recommendations", on the three routes
  laid out in the phone repository's `docs/POS_INTEGRATION.md` §2). Built 2026-11-16 (M7-T13), off by default, not deployed.
- **Date:** 2026-11-16
- **Related tasks:** M7-T09, new M7-T13; ADR-0004, ADR-0008, ADR-0015; owner question Q-12

## Context

The AI phone agent lives in its own repository (`mikehamm1321/cassidys-phone-ordering`): a
voice worker on LiveKit Cloud and a backend on Vercel. The hub's AI order routes
(`/v1/integrations/ai-orders`, M7-T01 to T08) are finished, but they live on the hub, a PC in
the shop that listens on the shop's own network and, by ADR-0015, is never reachable from the
internet. `docs/specifications/AI_ORDERS.md` left "how the agent reaches the hub" undecided.

The agent's adapter (M7-T09) is now built in the phone repository against the hub contract and
has been run against a development hub on `localhost`. It needs only a base URL and a key.

During a call the agent needs the hub's answers live: the menu, whether the shop is open, a
quote after each change (the caller is read the total), and structured clarifications when a
cart cannot be priced. A route that only delivers the finished order is not enough.

## Decision

1. **The hosted ordering service (`packages/ordering`, `apps/cloud-api`, ADR-0015) serves the
   AI order routes to the agent.** It already holds the published menu the hub pushes, prices
   with `@cassidys/pricing` (the same package and version the hub runs) and hands orders to
   the hub when the hub asks. Nothing new is exposed at the shop and the hub still only calls
   out.
2. **Same contract, same paths.** The relay answers `GET /v1/integrations/ai/menu-schema`,
   `GET /v1/integrations/ai-orders/status`, `POST /v1/integrations/ai-orders/quote` and
   `POST /v1/integrations/ai-orders` with the schemas in `packages/contracts/src/ai.ts` and
   the error codes of `AI_ORDERS.md`. The menu schema (`buildAiMenu`), the quote (`price`),
   the clarifications (`clarifyForAgent`) and the store status (`storeStatus`) are pure
   functions in `packages/pricing`, so the relay gives the answers the hub would give. The
   agent's configuration changes by one URL and one key.
3. **An AI order becomes a hub order exactly once, as an online order does.** The relay stores
   the order under the agent's `externalOrderId`; the hub claims it, creates the `AI_PHONE`
   draft through the code the hub's own AI route uses (caller details in `ai_order_requests`,
   customer matching, limits, the staff review queue), re-prices it with its own menu version
   and reports back. The hub's price is the price: a total that differs from the one the
   relay quoted is refused back to the agent, never silently changed.
4. **"Sent to the team" still means the hub has it.** The relay answers a create as
   `WAITING_FOR_STAFF` only after the hub accepted the order. If the hub does not take it
   within a short wait, the relay answers that it could not be confirmed and the agent hands
   the caller to a person (its "create got no answer" path). The order is then withdrawn or
   left for staff to see, never placed twice.
5. **Hub silent, phone orders pause.** With no hub heartbeat for 60 seconds the relay's status
   answers that the shop cannot take phone orders, as the storefront already does.
6. **Keys and limits.** The agent uses its own secret on the relay, separate from the hub's
   key and from the web storefront. Per-key limits on quotes and creates (Q-46) and a limit on
   failed key checks per address apply at the relay, since it is the part on the internet.
7. **First version: quote and create only.** Revise, cancel and transcripts through the relay
   come later; the agent already locks an order once it is submitted.

## Alternatives considered

- **The phone repository's store bridge** (a laptop in the shop pulls finished orders and
  posts them to the hub): no change here, but no hub quote during the call, so the caller
  would be read a total from the agent's own price list. Two pricers; ADR-0004 forbids it.
- **A tunnel or forwarded port to the hub:** simplest, and rejected by ADR-0015 for the same
  reason as for online ordering: it puts the shop's system of record on the internet.
- **Run the agent's backend inside the shop:** the voice worker still runs in the cloud and
  would need the same inbound path.

## Consequences

- New task **M7-T13**: the AI routes on the ordering service, the hub's intake for AI orders,
  the short wait and its "not confirmed" answer, limits, and the contract tests the hub
  routes already have run against the relay too (the 110-call harness is the obvious reuse).
- Price parity depends on the relay and the hub running the same pricing package and the same
  menu version; the hub's re-price at claim is the guard, as for web orders.
- Caller name and phone pass through the ordering service; it keeps them only until the hub
  has the order plus the short support window ADR-0015 already sets.
- The relay needs the hosting of ADR-0008 (Replit) to be live, so phone orders into the POS
  wait for the same deployment as online ordering (Q-58).
- Until M7-T13 is built the agent can be tried only against a hub on the same machine.
- Q-12 is answered by the phone repository itself (see `OPEN_QUESTIONS.md`).
