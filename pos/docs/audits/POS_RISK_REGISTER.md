# POS risk register (M10)

From the reliability playbook audit of 2026-11-09 (`POS_TEST_TRACEABILITY.md`). Severity:
**S0** blocker, **S1** high, **S2** medium, **S3** low. "Confirmed" means the lead read the
code and saw the problem, not only a reader's report. Gated items wait on an owner decision
and are not defects in what is built.

## Open: to fix in M10 (built code that can go wrong)

| # | Risk | IDs | Sev | Evidence | Fix | Status |
|---|---|---|---|---|---|---|
| R-01 | With no kitchen station enabled, Send succeeds and nothing prints or shows on the KDS | KT-01 | S1 | Confirmed: `routing.ts` returns early "to preserve dev operation"; a test asserts it | Refuse the fire on a live hub with no enabled station (dev keeps today's behaviour) | Fixed: a live hub refuses (409 KITCHEN_ROUTING_INCOMPLETE, "No kitchen station is turned on"); `production-routing.test.ts` |
| R-02 | A $0 order (100% comp, manager-approved) can never be settled, so it cannot be completed | PZ-18, PM-06 | S1 | Confirmed: nothing sets PAID or COMPED without a payment, and payments must be ≥ 1¢ | Settle a sent order whose total is $0 as COMPED; back to UNPAID if an edit makes it owe money | Fixed: a sent $0 order is COMPED, UNPAID again if an edit adds money; `orders-lifecycle-pg.test.ts` |
| R-03 | An item 86'd after the order was started is still accepted at Send (the order keeps its menu version) | PZ-10, CH-03, IV-08 | S1 | Reader report (orders/service.ts submit reprices on the pinned version) | Check availability against the current published menu at Send; refuse with the item named | Fixed: Send checks the current menu and names what is 86'd (422 ITEM_UNAVAILABLE); `orders-lifecycle-pg.test.ts` |
| R-04 | The same topping sent twice in one cart is charged twice, and it bypasses "pick at most N" | PZ-09, PZ-08 | S2 | Reader report (no dedupe in validate.ts; max counts distinct ids) | Refuse a repeated modifier in one scope with a clear error (quantity is the way to ask for two) | Fixed: refused as INVALID_ACTION naming the topping; `duplicate-modifiers.test.ts` |
| R-05 | A scheduled time in the past, or outside the day, is accepted | FT-09 | S2 | Confirmed: no check in orders/service.ts | Refuse a scheduled time before now; store hours wait on Q-27 | Fixed for past times (422 SCHEDULE_IN_PAST, 1-minute grace); store hours wait on Q-27; `orders-lifecycle-pg.test.ts` |
| R-06 | A pizza cancelled after the kitchen made it disappears from the ProfitPlus file (usage lost, no waste row) | IV-04 | S2 | Reader report; PROFITPLUS_EXPORT lists waste as not covered | Export a "Waste" row for orders cancelled after they were fired | Fixed: the ProfitPlus file lists food made then cancelled as Waste, no sales (new Sold or waste column); `profitplus-pg.test.ts`, `profitplus.test.ts` |
| R-07 | Allergies said on an AI call are only free text; no flag for staff | CH-13 | S2 | Reader report | Flag AI orders whose note mentions an allergy so staff confirm before accepting (Q-41 keeps a staff tap anyway) | Fixed in the POS: an AI order whose notes mention an allergy shows a warning to everyone checking it, quoting the note (`allergy-notice.test.tsx`, `order-entry.test.tsx`). What the phone agent says to callers about allergies is the agent's (outside this repo) |
| R-08 | A change after the kitchen started shows MODIFIED but needs no acknowledgement | KT-05 | S2 | Reader report | KDS keeps a modified ticket flagged until a cook acknowledges it | Fixed: a changed ticket is acknowledged ("Got it", the START event with who) before it can be bumped; the bump bar acknowledges first (`production-routing.test.ts`, `apps/kds/test/board.test.tsx`) |
| R-09 | Two hub processes on one database both pump realtime events (seen once in dev) | MG-09, FT-06 | S2 | Memory note T-03; duplicate fires are already idempotent | Single-instance lock for the pump and scheduler (advisory lock) | Fixed: a hub lease (`hub_leases`); a starting process takes it over, the older one waits and resumes only if the newer stops renewing; a lease that cannot be read lets the pump run (`outbox.test.ts` lease tests, `outbox-realtime.test.ts` two hubs) |
| R-10 | No kill-at-each-step suite: submit then fire is two calls, a crash between them leaves an accepted, unfired order until the terminal replays | OR-03, OR-04, OF-04 | S2 | Reader report; `tests/reliability` is a stub | M10-T05 fault-injection suite | Open |
| R-11 | No backup schedule, off-site copy, stale-backup alert or restore drill | HW-09, OF-13, MG-05 | S1 | Reader report; scripts exist as a proof of concept | M10-T04 | Partly fixed: freshness check, timed restore drill (PASS on the dev database), sealed off-site copy and the hub schedule script are built (`scripts/backup`); installing the schedule waits on the hub installer (M10-T03), the off-site destination on Q-19 |
| R-12 | No disk-full detection or alarm | OF-09 | S2 | Reader report | M10-T07 monitoring | Open |
| R-13 | No rate limit or dollar cap on AI orders; quantity limits untested | CH-18 | S2 | Reader report | Per-key rate limit and a cap that needs staff review above it | Fixed: per-key pace (20 orders, 120 quotes a minute) and size caps ($300, 30 items) with clear 429/422 answers; defaults await Q-46 (`ai-limits-pg.test.ts`) |
| R-14 | Out-of-order or repeated payment observations untested at the inbox (no webhook yet) | PM-02, OF-06 | S2 | Reader report | Test the inbox with three copies in reverse order | Tested: three reports of one capture applied newest first make one payment with one answer (`confirmed-card.test.ts`). The inbox only receives captures, so there is no state order to get wrong; the webhook endpoint itself is M6-T04d |
| R-15 | No test proves a consumer ignores a re-delivered outbox event | OF-05 | S3 | Reader report | Re-deliver to print and realtime consumers; assert one effect | Open |
| R-16 | Departure does not require the driver's bank to have been issued | DL-04 | S3 | Reader report | Require ISSUE_BANK before departure, or a manager override | Open |
| R-17 | A scheduled order whose timed send is refused (no kitchen station on, R-01) stays accepted past its time with no alert; the outbox retries | FT-08, KT-01 | S2 | Independent review of R-01 | Staff-visible alert for a scheduled send that failed (M10-T07 monitoring) | Fixed: the terminals' printer alert also says when no kitchen station is on (live hub) and when scheduled orders are past their kitchen time unsent (`printer-health.test.ts`, `schedule-past-pg.test.ts`) |
| R-18 | Send checks items and toppings against the current menu, but not a removed size, combo or channel, or an 86'd default or recipe topping | PZ-10, PZ-20 | S3 | Independent review of R-03 | Extend the check when sizes get their own availability (PZ-20) | Open |
| R-19 | The same topping on the whole pizza and on one half is still allowed and charged twice | PZ-09 | S3 | Independent review of R-04 | Refuse a topping on a half when it is already on the whole | Open |
| R-20 | A hub that died mid-request left its idempotency claim for 24 hours, so the terminal's retry of that Send was refused all day (and if the crash came before the order was saved, the kitchen never got it) | OF-04, OF-03 | S1 | Found by the lead while planning M10-T05 | An unfinished claim lapses after 2 minutes; a finished answer is still kept 24 hours | Fixed (`idempotency.test.ts` "lets a retry run once an unfinished claim is two minutes old") |

## Gated: waiting on an owner decision or a later milestone

| # | Risk | IDs | Waits on |
|---|---|---|---|
| G-01 | Refunds, split tender and void-with-payment are not built; a manager can cancel a paid order (the money shows as a customer credit in the journal) | PM-04, PM-09, PM-17, PM-19, OR-10 | M6-T07, M6-T09 (H-PAY) |
| G-02 | Counter cash, drawer kick and register close are not built | HW-04, PM-03, PM-18 | Q-40 |
| G-03 | Tips at the counter and tip adjustments | PM-11 | Q-10, Q-39 |
| G-04 | Real printers, reader and network not tested on hardware | HW-01, HW-02, HW-03, HW-05, KT-09, KT-14 | Q-08, M11 pilot |
| G-05 | Online ordering, web payment and offline holds | CH-05, CH-08, CH-15, CH-16, OF-02, OF-11, OF-15 | M8 |
| G-06 | SelbySoft history import | MG-06 | Q-11 |
| G-07 | Delivery-fee tax and the tax rounding rule | PZ-19, PM-14 | Q-06, accountant |
| G-08 | Store hours (closing time checks for scheduled orders) | FT-09 | Q-27 |
