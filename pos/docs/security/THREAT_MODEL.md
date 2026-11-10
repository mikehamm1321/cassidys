# Threat model (M10-T01)

Written 2026-11-09 from the code as shipped through M10-T07 (2129ee9) and an attack-surface
survey of every route, credential and data store. An engineering note for the owner and the
security review (M10-T02); not legal or compliance advice. Card data is covered separately
in [PCI_SCOPE.md](PCI_SCOPE.md).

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
| T-06 | **Sniff tokens and PINs on the shop Wi-Fi**: the hub serves plain HTTP | 2 | **Partly fixed (M10-T03a)**: the hub serves HTTPS with its certificate (HTTPS_PFX_FILE and a passphrase file; a wrong or missing file stops it at start) and serves the apps from the same address. Still to do (M10-T03c): the installer makes the certificate and installs its root on the terminals; until then terminals belong on a wired or staff-only network, never the guest Wi-Fi |
| T-07 | **No production way to create the first owner** (only the dev seed, PIN 1234, refuses production) | 4 | **Fixed (M10-T03b)**: `pnpm hub:setup owner` creates the first owner with a PIN they choose (asked twice, never shown; obvious and already-used PINs refused; one active owner per shop; audited). With no active owner it also restores access, to whoever holds the database password, which is the hub's own trust boundary |
| T-08 | A stolen terminal keeps its device token forever | 4 | **In place**: revoking the device ends its token and sessions (`auth-pg.test.ts`); staff still need a PIN on it |
| T-09 | A device-only WebSocket (no staff signed in) hears order, kitchen and dispatch updates | 2 with a device token | **Accepted**: kitchen screens work without a person signed in; money topics need staff |
| T-10 | Open read routes: health, menu, the AI menu schema, price quotes | 2 | **Accepted**: no private data; quotes save nothing |
| T-11 | A customer's name in the AI order's ticket note is shown to staff without customer access | 1 | **Accepted**: a pickup name on a ticket is normal; phone and address stay hidden |
| T-12 | Customer data in logs | 1, 4 | **Fixed (M10-T02)**: the logger redacts phones, emails, addresses and credentials one and two levels deep, and drops a database error's detail text, which quotes values (`log-redaction.test.ts`) |
| T-13 | Card data, Stripe keys | all | **In place**: see PCI_SCOPE.md (no card data in our code; restricted test keys on the hub only) |
| T-14 | AI agent flooding or oversized orders | 3 with a key | **In place**: pace and size limits (R-13, Q-46) |
| T-15 | Backups read off the disk or the off-site folder | 4 | **In place**: backups folder and key limited to SYSTEM and Administrators; off-site copies sealed with AES-256-GCM (M10-T04). **Open (M10-T03)**: BitLocker on the hub disk (BLUEPRINT §14.3) |
| T-16 | Order changes replayed or doubled after a crash | all | **In place**: idempotency keys, request keys on revisions (R-10, R-20) |
| T-17 | No security headers (frames, content type) on hub answers | 2 | **Fixed (M10-T02)**: every answer says nosniff, deny framing, no referrer, and no-store unless the route caches on purpose (`route-access.test.ts`) |
| T-18 | Restored backups bring back revoked keys, devices and staff | 4 | **In place**: the after-restore step prints the reminder (R-21); removal is by hand |
| T-19 | A dishonest employee voids, discounts or cancels to pocket cash | 1 | **In place**: manager approvals bound to the exact change, audited (M6-T10); refunds and counter cash wait on H-PAY |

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
