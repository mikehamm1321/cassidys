# Threat model (M10-T01)

Written 2026-11-09 from the code as shipped through M10-T07 (2129ee9) and an attack-surface
survey of every route, credential and data store. An engineering note for the owner and the
security review (M10-T02); not legal or compliance advice. Card data is covered separately
in [PCI_SCOPE.md](PCI_SCOPE.md).

Rows T-20 to T-24 (support step S0: screen error reports and incidents) were added 2026-11-16
from the code as built and reviewed (d9cb2cb; `docs/specifications/SUPPORT_AGENTS.md`, "S0 as
built").

## What we protect

| Asset | Why it matters |
|---|---|
| Orders and the kitchen flow | The shop stops if orders cannot be taken, sent or printed |
| Money records (payments, cash, the ledger) | Theft, wrong books, wrong tips |
| Staff PINs and sessions | A PIN is a person's identity: approvals, voids, refunds, pay rates (owner) |
| Customer data (names, phones, addresses) | Privacy (BLUEPRINT §14.3) |
| Stripe and integration keys | Charging cards, placing AI phone orders |
| Backups | Everything above, in one file |

## Who might attack

1. **A curious or dishonest employee** at a terminal, signed in with their own PIN (the
   most likely attacker: inside the shop, knows the system, has time between orders).
2. **Someone on the shop's Wi-Fi or LAN** (a guest, a neighbour, a compromised device).
3. **The internet**: the hub is not reachable from it (BLUEPRINT §14.5: outbound only); the
   AI phone agent reaches the hub only through its integration key.
4. **Physical access** to the hub PC (a break-in, a repair shop).

## Trust boundaries

- Terminal → hub (LAN, HTTP): device token (`X-Device-Token`, paired once) and, for staff
  actions, a session (`Authorization: Bearer`, from a PIN). Permissions are checked on the hub.
- AI phone agent → hub: integration key (`X-Api-Key`), its own routes, rate and size limits.
- Hub → Stripe, address lookup, ntfy, heartbeat: outbound HTTPS only.
- Hub process → database: local connection on the hub PC.
- Screen → hub, error reports and check-ins (S0): `POST /v1/client-errors` and
  `POST /v1/screens/check-in` need a paired device's token but **nobody signed in**, and they
  accept free text (an error message and a stack). Reading what was stored needs a staff
  session with `DEVICE_REGISTER` (managers, the owner).

## Threats and what stops them

Status: **Fixed** (this task, with tests), **In place** (already built), **Open** (with the
task that closes it), **Accepted** (a deliberate trade-off, with the reason).

| # | Threat | Attacker | Status |
|---|---|---|---|
| T-01 | **Find another person's PIN through manager approval.** Approval had no wrong-PIN limit, and a refusal named whose PIN it was ("Dana cannot approve this"): a cashier could find the owner's PIN in a few hundred tries, and the PIN alone signs in | 1 | **Fixed**: approval spends the terminal's PIN budget; the refusal names no one; refusals are audited with who asked and whose PIN it was (`pin-guessing-pg.test.ts`) |
| T-02 | **Guess PINs in parallel** past the 5-try lockout (the lock was read before any failure was written) | 1, 2 with a device token | **Fixed**: a try is taken from the budget before the PIN is checked, atomically; over the budget it is refused unchecked |
| T-03 | **Reset the count with your own PIN** (four guesses, sign in yourself, four more) | 1 | **Fixed**: a right PIN gives back only its own try, and only in the window it was taken from; the count restarts 15 minutes after the window's first try |
| T-04 | **Guess a live pairing code** (6 digits, 10 minutes, open route) to pair a rogue terminal | 2 | **Fixed**: ten tries in ten minutes, counted as they arrive (a burst cannot slip past), then pairing stops for ten minutes. Accepted side effect: anyone on the LAN can hold off pairing ten minutes at a time; pairing is rare |
| T-05 | Slow PIN guessing within the limits (4 wrong per 15 minutes per terminal stays unlocked, about 380 a day; with 20 staff and unique 4-digit PINs a valid PIN in about 500 guesses). A manager can pair extra terminals, each with its own budget | 1 | **Detected**: every wrong PIN is audited (where it was typed, never the PIN), and the monitor tells the owner at 15 wrong PINs or 3 lockouts in an hour (`monitoring-checks.test.ts`). **Owner decision (Q-49, 2026-11-09)**: 4-digit PINs for now; revisit if the alert fires. Rejected: a shop-wide hard limit, because one person typing wrong PINs could then lock every terminal mid-rush |
| T-05b | **Test a PIN against a locked employee.** The employee lock was read after the PIN matched, so "locked" meant "right PIN" | 1 | **Fixed (2026-11-24, R-111)**: a locked employee's PIN is never looked at by name, and is a wrong PIN without a name (`pin-guessing-pg.test.ts`, "a locked employee (S-3)") |
| T-06 | **Sniff tokens and PINs on the shop Wi-Fi**: the hub serves plain HTTP | 2 | **Partly fixed (M10-T03a)**: the hub serves HTTPS with its certificate (HTTPS_PFX_FILE and a passphrase file; a wrong or missing file stops it at start) and serves the apps from the same address. Still to do (M10-T03c): the installer makes the certificate and installs its root on the terminals; until then terminals belong on a wired or staff-only network, never the guest Wi-Fi |
| T-07 | **No production way to create the first owner** (only the dev seed, PIN 1234, refuses production) | 4 | **Fixed (M10-T03b)**: `pnpm hub:setup owner` creates the first owner with a PIN they choose (asked twice, never shown; obvious and already-used PINs refused; one active owner per shop; audited). With no active owner it also restores access, to whoever holds the database password, which is the hub's own trust boundary |
| T-08 | A stolen terminal keeps its device token forever | 4 | **In place**: revoking the device ends its token and sessions (`auth-pg.test.ts`); staff still need a PIN on it |
| T-09 | A device-only WebSocket (no staff signed in) hears order, kitchen and dispatch updates | 2 with a device token | **Accepted**: kitchen screens work without a person signed in; money topics need staff |
| T-10 | Open read routes: health, menu, the AI menu schema, price quotes | 2 | **Accepted, with one correction (2026-11-24, R-112):** the menu route returns coupon codes, policies and notes, which are not for customers; health, the AI menu and quotes hold no private data, and since R-109 a quote no longer names coupon codes. Quotes save nothing |
| T-11 | A customer's name in the AI order's ticket note is shown to staff without customer access | 1 | **Accepted**: a pickup name on a ticket is normal; phone and address stay hidden |
| T-12 | Customer data in logs | 1, 4 | **Fixed (M10-T02)**: the logger redacts phones, emails, addresses and credentials one and two levels deep, and drops a database error's detail text, which quotes values (`log-redaction.test.ts`) |
| T-13 | Card data, Stripe keys | all | **In place**: see PCI_SCOPE.md (no card data in our code; restricted test keys on the hub only) |
| T-14 | AI agent flooding or oversized orders | 3 with a key | **In place**: pace and size limits (R-13, Q-46) |
| T-15 | Backups read off the disk or the off-site folder | 4 | **In place**: backups folder and key limited to SYSTEM and Administrators; off-site copies sealed with AES-256-GCM (M10-T04). **Open (M10-T03)**: BitLocker on the hub disk (BLUEPRINT §14.3) |
| T-16 | Order changes replayed or doubled after a crash | all | **In place**: idempotency keys, request keys on revisions (R-10, R-20) |
| T-17 | No security headers (frames, content type) on hub answers | 2 | **Fixed (M10-T02)**: every answer says nosniff, deny framing, no referrer, and no-store unless the route caches on purpose (`route-access.test.ts`) |
| T-18 | Restored backups bring back revoked keys, devices and staff | 4 | **In place**: the after-restore step prints the reminder (R-21); removal is by hand |
| T-19 | A dishonest employee voids, discounts or cancels to pocket cash | 1 | **In place**: manager approvals bound to the exact change, audited (M6-T10); refunds and counter cash wait on H-PAY |
| T-20 | **Flood the error-report route** to fill the incident tables or the hub's disk, or bury real problems. No PIN is needed, only a paired device | 1, 2 with a device token | **In place (S0)**: per device, 60 report entries and 200,000 bytes of text a minute; a batch that does not fit is refused whole (429) and costs nothing; nothing is queued on the hub; at most 20 reports a request, message 500 and stacks 4,000 characters; strict schemas (unknown fields refused). The device is the one its token names, never one the report claims. Repeats of one problem join one incident with an exact count, with at most one "seen again" history row per incident per device per 10 minutes. New incidents for errors, rejections and freezes: 20 a device an hour and 300 open at the shop; beyond that, reports are counted on one standing entry, "A screen is reporting many different errors", with no text kept. Resolved incidents are deleted after 90 days; the `disk` check alerts; revoking a device ends its token (T-08) (`apps/api/test/support-pg.test.ts`, `support-review-pg.test.ts`, `packages/database/test/support-incidents.test.ts`, `support-review.test.ts`). **Accepted:** a crash is never set aside, so a hostile paired device can still open many crash incidents, bounded by the per-minute limits, until it is revoked |
| T-21 | **A crash loop**: a screen that crashes as it loads reports again on every reload, and a reporter that retries at once makes it worse; or the reporter itself throws and breaks the screen | 1 (by accident) | **In place (S0)**: the screen groups the same error and sends a count; at most 30 reports a minute and 20 waiting; a batch every 5 seconds at most; when the hub does not answer or is busy the next try waits 5 seconds, doubling up to 60; a report refused for good (400, 401) is dropped; the reporter never throws and never reports its own errors; the hub's per-device limit and deduplication above (`packages/ui/test/support-reporter.test.ts`: "a render loop sends at most 30 reports a minute", "backs off between attempts", "a send that throws is swallowed, never reported, never retried in a loop"). **Not checked yet:** the Friday-rush gate with the reporter running |
| T-22 | **Misleading or hostile text.** A hostile or compromised terminal plants words a manager reads on the Support tab ("Owner says: reset the PINs", a number to call), or, later, words meant to steer an AI model ("ignore your rules") | 1, 2 with a device token | **In place (S0)**: an incident's title is the hub's own words, made from the app and the kind ("The order screen crashed", "An error on the order screen"), never the sender's; the sender's message is shown only as a short hint under it and in the detail; the cleaning removes phone numbers, emails and the origin of web addresses; screen names come from the hub's pairing; nothing on the tab acts on the shop, and the runbook says a line never asks anyone to do anything. The evidence bundle says its text is evidence, not instructions. For S1: the model cannot act (`SUPPORT_AGENTS.md` §3 rules 3 and 7). **Remains:** a manager can still be fooled by plain words in the hint; reopen this row before S1 |
| T-23 | **A customer detail in an error.** An error message or stack quotes what was on screen: a phone, an address, a name | 1, 4 | **In place (S0)**: screens send no order contents, typed text, form values or full page addresses; the hub cleans every text before matching or storing it (`redactTechnicalText`: emails, phones, cards, street addresses, PIN and token values, keys, the values of name, phone, email, address and note keys in JSON-like text); only managers and the owner can read incidents; `pnpm hub:diagnose` cleans again and refuses to write anything if something is left; deleted 90 days after resolved; nothing leaves the hub in S0 (PRIVACY.md) (`packages/domain/test/support-redaction.test.ts`, `support-redaction-review.test.ts`, `apps/api/test/support-pg.test.ts` "keeps planted personal data out of the database, the answers and the log", `services/worker/test/diagnose-e2e.test.ts`). **Accepted:** a name written as plain text with no key in front of it stays (judged unlikely: screen errors in this code do not put customer data in their messages); revisit before S1 sends anything |
| T-24 | **Stored text shown as a web page.** A report's message or stack holds HTML or script (`<img src=x onerror=…>`) that runs in the back office when a manager opens the incident, with the manager's session | 1, 2 with a device token | **In place (S0)**: every text from a report is shown as text, never as HTML: React escapes it by default, and the back office uses no `dangerouslySetInnerHTML` (checked 2026-11-16); the stacks are shown in a plain preformatted block; the screen name is limited to lower-case letters, digits and dashes; the hub's security headers (T-17); a test plants `<script>`, `<img onerror>`, a `javascript:` link and a Markdown link in every text the tab shows (title, message, both stacks, screen names, who saw it, a note) and checks they show as plain characters, with no element made from them, and that the tab's code writes no HTML and builds no link (`apps/admin/test/support-plain-text.test.tsx`) |
| T-25 | **List the shop's coupon codes from the website.** A wrong code in a cart was answered with "did you mean" and real codes; a blank and a few single letters listed them all, the counter-only staff code among them | 3 | **Fixed (2026-11-24, R-109)**: an unknown code is answered with what was typed and nothing else, on every channel (`packages/ordering/test/coupon-privacy.test.ts`). **Remains:** a code guessed exactly is told it "cannot be used via WEB" |
| T-26 | **Bury the order screen in junk web orders.** The website's limit of 40 waiting orders counted only orders the hub had not yet picked up, and the hub picks each up in seconds, so it never applied | 3 | **Fixed (2026-11-24, R-110)**: every unanswered order counts, and the hub makes no new web draft while 40 of its own are open (`waiting-cap.test.ts`, `online-draft-cap.test.ts`). **Remains:** the per-address limits are kept in one process's memory, so the website service runs as one copy (R-114) |

## Review

Independent read-only review of the PIN fixes (2026-11-09): no blocker. Its findings were
checked in the code and decided by the lead: a burst of pairing codes slipped past the
limit (fixed: tries counted on arrival); a refund could land in the next window (fixed);
slow guessing and extra terminals (detected and alerted, see T-05; the suggested shop-wide
hard limit was rejected as a denial-of-service risk); refused approvals were not audited
(fixed). Accepted: a named employee's own counter sees only four of five wrong PINs on the
terminal that locks (the terminal lock is the defence that matters).

## Not covered here

Fraud in payments beyond the above (Stripe's side), the cloud and online ordering (M8, not
built), and the physical security of the shop.
