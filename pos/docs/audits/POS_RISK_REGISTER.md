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
| R-10 | No kill-at-each-step suite: submit then fire is two calls, a crash between them leaves an accepted, unfired order until the terminal replays | OR-03, OR-04, OF-04 | S2 | Reader report; `tests/reliability` is a stub | M10-T05 fault-injection suite | Fixed: a replay after a hub crash finds the revision its request already wrote and answers with the saved order, not a stale-revision refusal; an order for now still only accepted 3 minutes on alerts every terminal (`restart-mid-submit-pg.test.ts`) |
| R-11 | No backup schedule, off-site copy, stale-backup alert or restore drill | HW-09, OF-13, MG-05 | S1 | Reader report; scripts exist as a proof of concept | M10-T04 | Partly fixed: freshness check, timed restore drill (PASS on the dev database), sealed off-site copy and the hub schedule script are built (`scripts/backup`); installing the schedule waits on the hub installer (M10-T03), the off-site destination on Q-19 |
| R-12 | No disk-full detection or alarm | OF-09 | S2 | Reader report | M10-T07 monitoring | Fixed: the hub monitor checks free space every minute (warning under 10% or 5 GB, critical under 5% or 2 GB) and alerts (`monitor.test.ts`); the phone channel is Q-48 |
| R-13 | No rate limit or dollar cap on AI orders; quantity limits untested | CH-18 | S2 | Reader report | Per-key rate limit and a cap that needs staff review above it | Fixed: per-key pace (20 orders, 120 quotes a minute) and size caps ($300, 30 items) with clear 429/422 answers; defaults await Q-46 (`ai-limits-pg.test.ts`) |
| R-14 | Out-of-order or repeated payment observations untested at the inbox (no webhook yet) | PM-02, OF-06 | S2 | Reader report | Test the inbox with three copies in reverse order | Tested: three reports of one capture applied newest first make one payment with one answer (`confirmed-card.test.ts`). The inbox only receives captures, so there is no state order to get wrong; the webhook endpoint itself is M6-T04d |
| R-15 | No test proves a consumer ignores a re-delivered outbox event | OF-05 | S3 | Reader report | Re-deliver to print and realtime consumers; assert one effect | Fixed: realtime publishes each outbox event id once (`ws.test.ts`, `outbox-realtime.test.ts`); print jobs already de-duplicate by key (`print-jobs.test.ts`) |
| R-16 | Departure does not require the driver's bank to have been issued | DL-04 | S3 | Reader report | Require ISSUE_BANK before departure, or a manager override | Open |
| R-17 | A scheduled order whose timed send is refused (no kitchen station on, R-01) stays accepted past its time with no alert; the outbox retries | FT-08, KT-01 | S2 | Independent review of R-01 | Staff-visible alert for a scheduled send that failed (M10-T07 monitoring) | Fixed: the terminals' printer alert also says when no kitchen station is on (live hub) and when scheduled orders are past their kitchen time unsent (`printer-health.test.ts`, `schedule-past-pg.test.ts`) |
| R-18 | Send checks items and toppings against the current menu, but not a removed size, combo or channel, or an 86'd default or recipe topping | PZ-10, PZ-20 | S3 | Independent review of R-03 | Extend the check when sizes get their own availability (PZ-20) | Open |
| R-19 | The same topping on the whole pizza and on one half is still allowed and charged twice | PZ-09 | S3 | Independent review of R-04 | Refuse a topping on a half when it is already on the whole | Open |
| R-20 | A hub that died mid-request left its idempotency claim for 24 hours, so the terminal's retry of that Send was refused all day (and if the crash came before the order was saved, the kitchen never got it) | OF-04, OF-03 | S1 | Found by the lead while planning M10-T05 | An unfinished claim lapses after 2 minutes; a finished answer is still kept 24 hours | Fixed (`idempotency.test.ts` "lets a retry run once an unfinished claim is two minutes old") |
| R-21 | After restoring a backup (up to 5 minutes old), order numbers already on printed tickets are handed out again, and sign-ins and manager approvals used after the backup come back | §15.4 restore, MG-09 | S2 | Found by the lead while building M10-T05e | After-restore step: numbers jump (Q-47: 100, or 5 per minute lost), sign-ins end, approvals and pairing codes lapse, unsent print jobs need a check, due scheduled sends are held, audited; `restore` runs it | Fixed (`after-restore.test.ts`); card payments after the backup are checked by hand at the provider (DR runbook, H-PAY) |
| R-22 | Manager approval had no wrong-PIN limit and its refusal named the PIN's owner: a cashier could find the owner's PIN (which alone signs in) | none (security, BLUEPRINT §14) | S1 | Attack-surface survey for M10-T01, confirmed by the lead | Approval spends the terminal's PIN budget; refusal names no one; refusals audited | Fixed (`pin-guessing-pg.test.ts`) |
| R-23 | PIN guesses sent at once passed the lockout, and signing in with your own PIN reset the count | none (security, BLUEPRINT §14) | S2 | Survey; known since M9-T08b | A try is taken before the PIN is checked, atomically; a right PIN refunds only its own try in its own window | Fixed (`pin-guessing-pg.test.ts`) |
| R-24 | A live 6-digit pairing code could be guessed on the open pairing route | none (security, BLUEPRINT §14) | S2 | Survey | Ten tries in ten minutes, counted on arrival | Fixed (`pin-guessing-pg.test.ts`) |
| R-25 | The hub serves plain HTTP on the LAN: tokens and PINs readable on a shared Wi-Fi | §14.5 | S2 | Survey | HTTPS with a hub certificate (M10-T03); terminals on a staff-only network until then | Partly fixed: HTTPS serving built (M10-T03a); certificate creation and terminal trust in the installer (M10-T03c) |
| R-26 | No production way to create the first owner (dev seed only) | none (security, BLUEPRINT §14) | S2 | Survey | Installer creates the owner with a chosen PIN (M10-T03) | Fixed: `pnpm hub:setup owner` (M10-T03b); was Open (M10-T03) |

## Support step S0 (added 2026-11-16)

Risks S0 addresses or brings in (`docs/specifications/SUPPORT_AGENTS.md`, owner's go-ahead
2026-11-16, Q-86). Built and reviewed 2026-11-16 (through d9cb2cb); the tests named are in the
code at that commit.

| # | Risk | IDs | Sev | Evidence | Fix | Status |
|---|---|---|---|---|---|---|
| R-93 | A crash or a freeze at the counter leaves no trace: the crash screen logs only to the browser, a frozen screen reports nothing, a quiet kitchen screen is noticed only by the cooks | none (support, S0) | S2 | `SUPPORT_AGENTS.md` §2 items 1 and 2 | Screens report crashes, uncaught errors, unhandled promises and freezes of 10 s or more to `POST /v1/client-errors` and check in every 30 s; the hub keeps one incident per problem, shown on the back office **Support** tab; the monitor's `screens` check warns about a screen quiet for 120 s without closing | Fixed (`packages/ui/test/support-reporter.test.ts`, `support-freeze.test.ts`, `packages/database/test/support-incidents.test.ts`, `packages/database/test/monitoring-screens.test.ts`, `services/worker/test/monitor-incidents.test.ts`); seen on a development hub in a real browser. Not yet on Windows, the shop hub, real kitchen and driver screens |
| R-94 | Report flooding: a crash loop or a hostile paired device fills the incident tables or the disk | none (security, S0); THREAT_MODEL T-20, T-21 | S2 | Contract limits | Per device 60 report entries and 200,000 bytes a minute, refused whole (429), never queued; 20 a batch; size limits; repeats join one incident with an exact count and at most one history row per device per 10 minutes; 20 new incidents a device an hour and 300 open a shop, then one standing "A screen is reporting many different errors" entry with no text; resolved deleted after 90 days; the `disk` check | Fixed (`apps/api/test/support-pg.test.ts` "counts entries in `reports` against the per-minute limit", `support-review-pg.test.ts` "refuses a batch that does not fit whole", "limits the bytes of report text"; `packages/database/test/support-incidents.test.ts` "writes at most one SEEN event per device per 10 minutes", "caps new incidents per device per hour", "caps open incidents per location"). Accepted: a crash is never set aside, so a hostile device can still open many crash incidents, bounded by the per-minute limits |
| R-95 | Personal data in an error text: a message or stack quotes a phone, an address, a card number or a secret, and it is stored, shown or put in a bundle | none (privacy, S0); THREAT_MODEL T-23 | S1 | Contract privacy note | Screens send no order contents, typed text or full page addresses; the hub cleans every text with `redactTechnicalText` before storing; only managers and the owner read it; `pnpm hub:diagnose` cleans again and refuses to write anything if something is left; nothing leaves the hub in S0 | Fixed (`packages/domain/test/support-redaction.test.ts`, `support-redaction-review.test.ts`; `apps/api/test/support-pg.test.ts` "keeps planted personal data out of the database, the answers and the log"; `packages/database/test/support-incidents.test.ts` "stores no planted personal data"; `services/worker/test/diagnose-e2e.test.ts` "refuses, writes nothing …"). Accepted gap: a name in plain text with no key stays (PRIVACY.md); revisit before S1 |
| R-96 | The reporter breaks a screen: it throws inside the order screen, or retries in a tight loop and slows or freezes the page it is watching | none (support, S0); THREAT_MODEL T-21 | S1 | `SUPPORT_AGENTS.md` §3 rule 1 | The reporter never throws and never reports its own errors; at most 30 reports a minute and 20 waiting; retries wait 5 s, doubling to 60 s; a report refused for good is dropped; without a usable Worker it runs without the freeze watcher | Fixed (`packages/ui/test/support-reporter.test.ts` "a send that throws is swallowed, never reported, never retried in a loop", "error objects with throwing getters do not escape", "backs off between attempts", "a render loop sends at most 30 reports a minute"). Still open: the Friday-rush gate with the reporter running |

## Gated: waiting on an owner decision or a later milestone

| # | Risk | IDs | Waits on |
|---|---|---|---|
| G-01 | Split tender is not built. Card refunds are (M6-T09, 2026-11-10, TEST sandbox): cancelling a card-paid order offers its refund at once. Still open: tax-aware refund allocation (PM-09, the bookkeeper's call, Q-21), refunds on partly paid orders, cash refunds (Q-40) | PM-04, PM-09 | M6-T07 (Q-54 approved, sandbox), Q-21, Q-40 |
| G-02 | Counter cash, drawer kick and register close are not built | HW-04, PM-03, PM-18 | Q-40 |
| G-03 | Tips at the counter and tip adjustments | PM-11 | Q-10, Q-39 |
| G-04 | Real printers, reader and network not tested on hardware | HW-01, HW-02, HW-03, HW-05, KT-09, KT-14 | Q-08, M11 pilot |
| G-05 | Online ordering, web payment and offline holds | CH-05, CH-08, CH-15, CH-16, OF-02, OF-11, OF-15 | M8 |
| G-06 | SelbySoft history import | MG-06 | Q-11 |
| G-07 | Delivery-fee tax and the tax rounding rule | PZ-19, PM-14 | Q-06, accountant |
| G-08 | Store hours (closing time checks for scheduled orders) | FT-09 | Q-27 |

## Second audit, 2026-11-19

Nine read-only reviewers, one per area, went through the playbook against the code as it
stands after wave 25; the lead reproduced what they found, and eleven workers and the lead
fixed it test-first; two independent reviewers then read the fixes and their findings were
fixed too. No S0 was found: no path loses an accepted order, charges twice, or exposes card
data. "Fixed" below means a test failed before the change and passes after; the commit is on
branch `claude/cassdys-pos-audit-debug-gng0x8`. Statuses that changed in the tables above:
**R-19 is fixed (R-39), R-18 is fixed for items and toppings (R-67), R-16 is still open (Q-82), G-01 and G-02
are out of date** (split tender, counter cash, the drawer and the daily close are built; only
the counted register close still waits on Q-40).

### Fixed

| # | Risk | IDs | Sev | Fix and test |
|---|---|---|---|---|
| R-27 | Every change to a sent order priced the whole order again at that minute: a timed price ended for food already sold (a 5.00 lunch pizza became 7.19 when a note was added at 4:30), and after closing the change was refused while the kitchen was still making the order. A web or phone-agent order placed before the last-order time was refused when staff tapped Send after it | PZ-13, invariant 3, CH-01 | S1 | A sent order is priced as at its sale, a web or phone-agent order as at the time it was placed; `accepted-prices-pg.test.ts` |
| R-28 | A payment or dispatch step on a future order moved its kitchen send to 15 minutes before the time, whatever the shop's lead time | FT-01, FT-08 | S2 | The order keeps the lead it was scheduled with; `schedule-lead-pg.test.ts` |
| R-29 | The phone agent's pace and size limits were not applied to changes: a one-item order could be revised to 99 pizzas ($2,176); and they were skipped whenever today's menu could not price the cart | CH-18 (R-13 was half fixed) | S1 | Same limits on changes; the item limit needs no price; `ai-limits-pg.test.ts` |
| R-30 | A card number typed into an order note, a line note, delivery instructions or a name was stored for good, kept in the cloud for a day, printed on the kitchen ticket | §9 S0 policy, §14.1 | S1 | Every free-text field read from outside masks what reads as a card number; `card-numbers.test.ts` |
| R-31 | The website service would not start with the setting its runbook gives (`TRUST_PROXY=true`); without it every visitor shared one rate limit | §14.1 | S2 | `trust-proxy.test.ts`, `config.test.ts` |
| R-32 | An order for later placed while the shop is closed now was refused by the website service, by the hub, and the website could not even price it | CH-11 | S2 | Hours are checked at the chosen time; `audit-a6.test.ts`, `order-scheduled-hours-audit-pg.test.ts`, `apps/ordering/test/app.test.tsx` |
| R-33 | Two website orders from one phone arriving together both got in | CH-06 | S2 | Counted and saved in one step; `pg-store.test.ts` |
| R-34 | A BOGO coupon above 100% took money off the rest of the order (total 11.65 for 21.65) | PZ-14, PZ-16 | S1 | Schema caps BOGO at 100%, the engine never credits more than a unit costs; `coupon-over-credit.test.ts`, property test `discount-identity.test.ts` |
| R-35 | Menu item and size ids could be edited and were reused; recipe ounces on tickets and the ProfitPlus file follow the id | PZ-11 | S1 | Live ids are read-only in the editor and new ids never repeat; the hub refuses a removed id coming back; `menu-ids.test.tsx`, `menu-store.test.ts`, `admin-menu-pg.test.ts` |
| R-36 | Adding a size made every topping free on that size | MG-03 | S2 | Publish is blocked until the toppings have a price for it; `size-topping-prices.test.tsx` |
| R-37 | A percent typed wrongly (tax rate "9.725") saved the last value that parsed | §4.2 | S2 | The percent field blocks Save like a money field; `money-fields.test.tsx`. Still open: a field that is no longer on screen is not checked |
| R-38 | A swap sent on the whole of a half-and-half pizza was charged as a full-price extra and the kitchen never saw "NO" (37.39 for 34.29) | PZ-07 | S1 | Refused, naming the half; `split-substitute.test.ts`, fixtures AU-SPLITSUB-* |
| R-39 | The same topping on the whole pizza and on a half was charged twice (was R-19) | PZ-09 | S2 | Refused in the engine; the builder moves the topping instead; `duplicate-modifiers.test.ts`, `builder/state.test.ts` |
| R-40 | Two cart lines with one id credited a percent coupon twice | PZ-14 | S2 | `LINE_ID_DUPLICATE`; `line-ids.test.ts` |
| R-41 | An overnight time window matched the small hours of the listed day itself | §4.2 | S2 | `rules-hours.test.ts`, fixtures AU-WINDOW-* (the terminal's lunch window too) |
| R-42 | An item in a hidden category was still accepted from a cached website or agent cart | PZ-10 | S2 | `hidden-category.test.ts` |
| R-43 | An edit to an order in the kitchen sent it behind newer orders on the kitchen screen with its age back at zero | KT-11 | S1 | Sorted and aged by first send; `production-routing.test.ts`, `apps/kds/test/board.test.tsx` |
| R-44 | A delivery-zone change or a recipe edit printed a MODIFIED ticket with nothing on it, after the food was done | KT-05 | S2 | Only what a station's cooks see makes a new ticket; `production-routing.test.ts` |
| R-45 | A free item printed on every station's ticket (packed twice) | KT-02 | S2 | Printed where it is made; **changes paper: Q-78** |
| R-46 | A hung Windows print spooler stalled every printer and the cash drawer (the health check ran inside the print loop) | HW-01 | S1 | Health is its own task; `health-task.test.ts`. Timings unproven on hardware (Q-08) |
| R-47 | A printer that stalled turned its whole queue into "uncertain" tickets, and other printers waited behind it | KT-07, KT-08 | S1 | The printer pauses after an uncertain send; next printer by oldest ticket; `print-queue-recovery.test.ts` |
| R-48 | A one-minute paper change failed about four tickets for good; Retry got one try | KT-08 | S2 | A failure before any byte was written keeps trying; `print-recovery.test.ts` |
| R-49 | A ticket cancelled while being made jumped to the end of the list and could not be cleared | KT-06 | S2 | It stays put, reads STOP, and has "Got it"; `kitchen-pg.test.ts`, KDS tests |
| R-50 | Rerouting a wide slip to a narrower printer answered 500 | KT-09 | S3 | `print-queue-recovery.test.ts` |
| R-51 | After an outage longer than the 2-minute session, every queued order on a terminal was marked refused for good; then (first fix) one refused change held every other order | OF-03 | S1 | A 401 stops the replay with nothing marked; a 403 holds only that order; `drain-session.test.ts` |
| R-52 | A late answer after Sign out replaced the PIN screen; with the hub down an order could be started with nobody signed in | OR-06 | S1 | `shell-signed-out.test.tsx` |
| R-53 | A change made while the queue was being sent rebuilt the ticket from a stale copy; the next tap was refused and stuck | OF-03, OR-02 | S1 | `shell-drain-reconcile.test.tsx` |
| R-54 | The next person to sign in saw the previous person's open order with the customer's phone and address, without the right to see customers | CH-08, OR-06 | S2 | `shell-next-employee.test.tsx` |
| R-55 | A scheduled time typed in the spring-forward hour was saved an hour early; the device's time zone was used, not the shop's | FT-03, FT-04 | S2 | Refused with a plain message; first of the repeated hour, said; `local-iso.test.ts` (checked by the reviewer over 16,896 times in 11 zones) |
| R-56 | Cancelling a paid order left its Cash or Credit recorded with nothing shown; the day closed "ready" with the drawer short | PM-18, PM-19 | S1 | The terminal opens the payment record after such a cancel; the day-close review lists them (`cancel-paid-order.test.tsx`, `business-day.test.ts`). It does not block the close: Q-84 |
| R-57 | The loyalty sweep starved after about a week: members' orders never earned | §12.3 | S2 | `loyalty-sweep.test.ts` |
| R-58 | Time clock: a shift added into the future plus a punch paid 4.5 hours twice; a driver out on a run could clock out; a hub clock set back made clock-out answer 500; a cutoff in the repeated hour credited negative time | §12.2, OF-10 | S2 | `time-clock-audit.test.ts`, `time-clock-audit-pg.test.ts`, `labor-dst.test.ts` |
| R-59 | Hub restore put the dump into the live database: an older backup could not replace a newer schema and each failed try left the live database more broken | OF-13, MG-05 | S1 | The dump goes into a copy, is migrated there and swapped in by rename; a failure changes nothing; `restore.e2e.test.mjs` |
| R-60 | A disk that filled during a backup stayed full (the partial file was never removed) | OF-09 (R-12 was half fixed) | S1 | `lib.test.mjs`, `retention.test.mjs` |
| R-61 | A clock that jumped forward made clean-up delete all but one backup | HW-09 | S2 | Clean-up is held and the monitor says so; `retention.test.mjs`, `monitor.test.ts` |
| R-62 | A failed restore printed only "write EPIPE"; `verify --scratch` dropped any database it was given; a clock set back read as "backups are running" | OF-13 | S2 | `lib.test.mjs`, `policy.test.mjs` |
| R-63 | A re-install that failed part way left backups and the monitor switched off, and took no backup first | MG-01, MG-05 | S2 | Fixed by reading (`install.test.mjs`); **not yet run on Windows** |
| R-64 | With the printing service hung, the monitor said "ok" while tickets sat queued | KT-01, §11.4 | S1 | A ticket waiting 30 s warns, 2 min is critical; `printer-health.test.ts`, `monitoring-checks.test.ts` |
| R-65 | A cashier could change the type, table or time of an order the kitchen had, without a manager; clearing the time of an accepted order sent nothing to the kitchen | OR-09 | S2 | `order-edits-audit-pg.test.ts` |
| R-66 | An order could be created on any old published menu version, at its prices | PZ-12 | S2 | `MENU_VERSION_STALE`; same file |
| R-67 | Sold-out was read from the menu the order started on (R-18 for items and toppings) | PZ-10, CH-03 | S2 | Stock is read from today's menu, on drafts and on changes to sent orders; same file. Sizes still have no sold-out flag (Q-80) |
| R-68 | "First order" was whatever the request said | §14.1 | S3 | The hub decides from its records; same file |
| R-69 | A live connection survived its terminal being revoked or its person signing out | §14.1 | S3 | `ws-revoke-pg.test.ts` |
| R-70 | Setting a PIN told the caller, without limit, whether someone else had it | §14.1 | S3 | Spends the terminal's PIN budget, audited; `pin-guessing-pg.test.ts` |
| R-71 | The menu schema accepted a group needing more choices than it has, and names of sizes and items that do not exist | MG-03 | S3 | `menu.test.ts` |

### Open (found, not fixed)

| # | Risk | IDs | Sev | Why open |
|---|---|---|---|---|
| R-72 | An unpaid delivery marked "Out for delivery" by hand can never have its cash recorded or be completed; and anyone signed in can finish an order from the board | DL-05, DL-06 | S1 | Existing tests keep the hand path on purpose (a day with no driver shifts). Owner: Q-83 |
| R-73 | Cash a driver collected cannot be undone or refunded in the POS | PM-09 | S2 | Refund logic is behind the payments gate. Owner: Q-81 |
| R-74 | A cash refund recorded on a finished order does not open the drawer | HW-04 | S3 | Same gate |
| R-75 | An order taken ahead takes its number and sales day when taken; two "#57" on one day | FT-02 | S2 | Owner: Q-79 |
| R-76 | Cash or Credit taken at Finish and pay while the order is still queued (hub away) is announced only by a toast; nothing lasting says "payment taken, not recorded" | §13.2 | S2 | Needs a small design (a marker on the terminal and the board); not started |
| R-77 | No one-tap sold out for a topping or a size | PZ-20, CH-09 | S2 | Owner: Q-80 |
| R-78 | A planned run shows the driver every stop's phone, address and gate code before leaving; a driver can leave without a bank or without being clocked in (R-16) | DL-04, DL-09 | S3 | Owner: Q-82 |
| R-79 | An invalid amount, percent or id in the menu editor is not checked once its field is off screen | §4.2 | S3 | Needs the guard to remember fields, or to stop leaving a section |
| R-80 | Emoji and other non-Latin text in a note print as "?" ("Allergy: ? peanuts") | KT-T10 | S3 | Low; a small word table would do |
| R-81 | `services/worker` has a `start` entry that would fail and dead-letter every job if anyone ran it | MG-09 | S2, latent | Nothing starts it; remove or gate it |
| R-82 | On Windows, stopping the hub task by force may count as a failure and restart it a minute later, in the middle of a restore | MG-02 | S2, unverified | Needs the real hub PC |
| R-83 | CI has no secret scan and no dependency audit; the scripts folder is not linted; the restore test is skipped unless a database suffix is set (it broke on 2026-11-19 and nothing showed it) | §16.5 | S3 | See `POS_ARCHITECTURE_GAPS.md` §3 |
| R-84 | Two tests fail on a loaded machine and pass alone (`order-entry.test.tsx` "edits a sent order…", `online-texts-pg.test.ts` "a started hub sends on its own…") | §16.5 | S3 | Real time in a test |
| R-85 | From the review, not changed: two printing services on one hub could each send a job to the same printer (only one runs); a printer reading is stamped when written, not when taken; a restore whose connection drops after the swap prints "nothing changed" (no data is lost) | KT-04, OF-13 | S3 | Recorded |

## After the owner's answers, 2026-11-22

The owner answered Q-78 to Q-85 (`docs/OPEN_QUESTIONS.md`, "Owner's answers, 2026-11-22").
Each answer was built test-first by a worker, an independent reviewer read the result (no
blocker, four major findings, all at the seams between the pieces), and those were fixed.
Three database migrations change trigger conditions or checks only (2026112201 to 2026112204;
no table or column). What that does to the open rows above:

| # | Was | Now |
|---|---|---|
| R-72 | Unpaid delivery marked out by hand; anyone can finish an order | **Fixed (Q-83).** The hand steps need the dispatch right; an order that owes money is refused (`DELIVERY_UNPAID_NEEDS_RUN`); the counter can take cash for a delivery that is on no run, and the pay screen offers it; "Picked up", "Served", "Completed" need the right to edit orders. `orders-reopen-cancel-pg.test.ts`, `driver-cash-returns.test.ts`, `pay-sheet.test.tsx` |
| R-73 | Driver cash cannot be undone or refunded | **Fixed once the driver is cashed out (Q-81).** Refund on a completed order, or undo as money given back on an order a manager cancelled after the sale; from the drawer; the close, the settlement guard and the journal tie to the cent in tests. **Still open:** giving money back while the driver still holds it (refused with "cash the driver out first") |
| R-74 | A cash refund does not open the drawer | **Fixed.** `tender-refund.test.ts` |
| R-75 | An order taken ahead takes its number and sales day when taken | **Fixed (Q-79).** It has neither until its day's first release, then the next number of that day. Money taken earlier shows on its own lines at both closes. `number-on-the-day-pg.test.ts`. **Limit:** an order moved to another day after it was numbered keeps its number and day |
| R-77 | No one-tap sold out for a topping or a size | **Fixed (Q-80), manager only.** Sizes that are not pizza sizes are refused. `item-availability-toppings-sizes-pg.test.ts`, `sold-out.test.ts`. Nothing clears a sold-out mark at the end of the day |
| R-78 | Driver can leave without a bank or a clock-in; planned stops show details early | **Fixed for the first two (Q-82):** a run cannot start until the driver is clocked in and has a bank recorded ($0 counts). `dispatch-readiness.test.ts`. The phone keeps showing the whole delivery, by the owner's choice. R-16 is closed by this |
| R-56 | Cancelled orders holding money listed at the close, not blocking | **Now blocks (Q-84)** until the money is recorded as returned or a manager marks it "the shop kept this money" with a reason; includes orders taken ahead and cancelled before their day. `business-day.test.ts`, `held-ahead-pg.test.ts` |
| R-45 | Free items printed at one station (Q-78 asked) | **Settled (Q-78):** the kitchen prints only kitchen food. Salads, sides, drinks and free items that are not kitchen food are on the driver's slip, the receipt and the Orders board's "Add at the counter" list. An order with nothing for the kitchen is ready when sent. `kitchen-front-routing.test.ts`, `kitchen-front-only-pg.test.ts` |

New with this work:

| # | Item | Sev | State |
|---|---|---|---|
| R-86 | A manager can cancel an order after it has left or been finished (`cancel-after-sale`, its own event; no kitchen paper; loyalty points taken back; counted under its own label in the operations report) | n/a | Built (Q-81). Refused, with what to do instead, when the order's day is closed, its run is still out, the driver is not cashed out, a refund is already recorded on it, or a payment on it was corrected between Cash and Credit |
| R-87 | On a hub that is already installed, salads and sides still print in the kitchen until two things are done: the printer file is reloaded without those two routes, and Salads and Sides get Kitchen station `none` in the back office (the menu update script that would do it refuses to run on a production hub) | S2 at go-live | Open: `docs/runbooks/hub-install.md`, "After upgrading". A fresh install needs neither |
| R-88 | With automatic dispatch on, the planner plans every ready delivery, so "take cash at the counter first" is often refused because the order is already on a plan | S3 | Open: the owner may want paying at the counter to take the order off its plan |
| R-89 | Turning a size back on turns it on for every item, including one set out on purpose in the back office (the confirm says so) | S3 | Open |
| R-90 | Screens outside the terminal's order flow still name an order without a number poorly (back-office customers tab says "a draft"; dispatch and the driver page show a short id) | S3 | Open |
| R-91 | One more test fails only on a loaded machine: `packages/database/test/checkout-presentation.test.ts` "reports the same request submitted twice at once…" (passes alone three times) | S3 | Open, with R-84 |
| R-92 | None of the screens changed since 2026-11-19 has been looked at in a browser or on a terminal; all of it is covered by tests only | S2 for go-live | Open: the list is in `POS_RELEASE_GO_NO_GO.md` |

## The no-hardware sitting, 2026-11-23

Work on `integration/2026-11` (the audit branch and the support and phone-relay branch joined;
the support risks R-27 to R-30 of that branch are R-93 to R-96 here). What it does to the rows
above, and what it found. Each fix has a test that failed first; "seen" means looked at in a
real browser against a running hub, "tests only" means not.

| # | Was | Now |
|---|---|---|
| R-76 | Cash or Credit taken while the order could not reach the hub was said once (a toast, or a line on the Pay sheet) | **Fixed, tests only.** The terminal keeps a reminder in its own store (it survives a reload) and shows it under the header on every screen and on the order's row of the Orders board: "Payment taken, not recorded yet", how it was paid, how much, when, by whom, the order, and what to do for the state the hub shows (still waiting, unpaid, part paid, paid, no charge, cancelled, refunded, never taken by the hub). It is made at Finish & pay when the send only queues or someone else is signed in by the time it answers, and from the Pay sheet on an order with changes waiting (two new buttons there, "Cash taken" and "Credit taken"). The terminal records nothing itself and never removes a reminder itself: an independent review showed that removing it when the hub says "paid" would hide a customer charged twice. `taken-payments*.test.*`, `finish-pay.test.tsx`, `pay-sheet.test.tsx`, `board.test.tsx`; 21 planted bugs, all caught. **Limits:** the reminder is on the terminal that took the money (another terminal shows the order unpaid); removing one is asked first but is not recorded anywhere and needs no manager; the hub's own card reader choice (switched off, ADR-0014) while queued still gives only its toast |
| R-90 | Dispatch and the driver's phone named an order without a number by six letters of its id; the back-office customers tab called it "a draft" | **Fixed, tests only.** One helper in `packages/domain` (`deliveryOrderLabel`) gives what the terminal's order screens give: "#13", or before a number "Sat 6:00 PM · Dana" from the promised time and the customer. The dispatch board, its assignment panel and the driver's phone use it; the customers tab names an open order by its number, or "the order for Sat 6:00 PM" (the erase refusal now carries each open order's time). The driver's phone also showed "Promised 11/23/2026, 4:08:07 AM" (seen in the walk-through): now "Promised 6:08 PM", with the day when it is not today. `order-numbering.test.ts`, `format.test.ts` (driver), `dispatch-order-label.test.ts`, `customers.test.tsx`, `customer-privacy-pg.test.ts` |
