# Security review (M10-T02)

2026-11-09, on the code through M10-T01 (859d133), following the threat model
([THREAT_MODEL.md](THREAT_MODEL.md)). An engineering review, not a penetration test by an
outside firm; the owner may still want one before go-live (BLUEPRINT §14.5).

## Results

| Area | What was checked | Result |
|---|---|---|
| Routes left open by mistake | The auth hook leaves a route open when it declares nothing. Every route is now listed at start-up; a route with neither `auth` nor `public: true` stops the hub from starting. The six open routes are pinned in a test (health, menu, AI menu schema, price quote, pairing, the WebSocket with its own ticket) | **Fixed** (`route-access.test.ts`) |
| Role escalation | For every route the hub serves (from its own route list, so new routes are covered automatically): no credential is refused; a cashier is refused every route needing a permission cashiers lack; a manager is refused the owner-only ones (staff, PINs, pay rates) | **No escalation found** (`route-permissions-pg.test.ts`, 3 planted bugs caught). Some routes check inside the code instead (any signed-in person, then the service decides): cancelling a sent order needs `ORDER_CANCEL` or an approval; firing and marking ready need their permissions, while the delivery and pickup steps are normal staff work; cash, dispatch and driver-shift commands check their manager actions; manager approval takes the approver's PIN. Those are covered by their own service tests, not by this matrix |
| PIN and pairing-code guessing | See THREAT_MODEL T-01 to T-05 (M10-T01) | **Fixed** earlier; slow guessing alerted |
| Secrets in the repository | Pre-commit scanner run over all 1,503 tracked files and over every line ever added in git history; new rules for the ntfy alert topic and heartbeat link | **Clean** (only fake test values with the opt-out marker) |
| Dependencies | `pnpm audit` | **Production: 0 known vulnerabilities.** Development only: 1 moderate (`minimatch` inside eslint, a pattern-matching slowdown; never runs on the hub). Upgrade when package installs work again (the offline store is incomplete) |
| Private data in logs | Redaction one level deep only; database errors logged whole (their detail quotes values such as a phone number) | **Fixed**: at the top and up to three levels deep, with the usual variant key names (`callerPhone`, `customer_name` and so on); a database error's detail dropped and values it quotes in its message blanked; errors logged under `err` or `error`; the cause and inner errors kept for debugging, cleaned the same way (`log-redaction.test.ts`) |
| Browser safety headers | None were sent | **Fixed**: nosniff, deny framing, no referrer, no-store unless a route caches |
| Card data and Stripe keys | See PCI_SCOPE.md | In place |
| SQL and code injection | No `eval`, no string-built SQL (Kysely throughout; the few raw `sql` fragments take bound parameters); the only child process is the Windows print helper with a fixed path, no shell | In place |

Checked by the browser suite after the changes: `pnpm test:cashier` 8/8 (pairing, ordering,
kitchen words, time clock, a 150-tap monkey run).

## Review

Independent read-only review (2026-11-09): no blocker. Each finding was checked in the code
and decided by the lead. Fixed: an explicit HEAD route skipped the start-up check; database
errors that quote a value in their message (an invalid id quotes the bad value); keys at the
top level, three levels down or under variant names; errors logged as `error`; the cause and
inner errors are kept instead of dropped; the history scan now reads files git calls binary
and lines added while merging. Recorded, not changed: permissions checked inside the code
(above); plain `name` is not redacted (item and staff names make logs readable); routes that
exist only under some settings (card routes, the caller-ID simulator outside production) are
checked at start-up but not in the permission matrix unless enabled.

## Still open (owner or installer)

- **HTTPS on the LAN** (R-25) and **the first owner account** (R-26): the hub installer,
  M10-T03. Until HTTPS, terminals belong on a wired or staff-only network, never the guest
  Wi-Fi.
- **BitLocker** on the hub disk (BLUEPRINT §14.3): installer.
- **eslint upgrade** for the development-only advisory, when installs work.
- An **outside penetration test** before go-live: the owner's choice (H-SPEND).
