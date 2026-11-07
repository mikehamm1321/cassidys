# ADR-0009: Card payments when the internet is down

- **Status:** Proposed (default in force until Q-09 is answered)
- **Date:** 2026-11-06
- **Related tasks:** M6-T05, M10-T05; owner question Q-09

## Context
Stripe Terminal smart readers authorize through Stripe's cloud, so an internet outage stops card authorization even though the hub keeps the rest of the store running (ADR-0001). Stripe offers an offline (store-and-forward) mode only for certain SDK and reader combinations, with the risk that a stored payment is later declined after the food has left.

## Decision (default)
When the hub detects the internet is down, every terminal shows a clear banner ("Internet offline: cards unavailable, cash only") and the card tender button is disabled; orders continue as normal. Offline card acceptance is **off**. If the owner chooses to accept offline cards (Q-09), it will be enabled only for the reader and SDK combinations Stripe documents as supported, with a per-transaction limit and a daily cap, and the exception report will list every offline-captured payment and its later outcome.

## Alternatives considered
- **Accept offline cards by default:** keeps sales flowing but shifts decline risk onto the shop and complicates reconciliation. Deferred to the owner's explicit choice.
- **Manual card imprint or keyed entry later:** keyed entry puts card numbers into staff hands and raises PCI scope. Rejected.

## Consequences
- Fault-injection tests (M10-T05) cover the internet-down banner and tender disablement.
- The policy is a config flag, so the owner's decision does not require code changes.
