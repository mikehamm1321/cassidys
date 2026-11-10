# Customer privacy: what the hub keeps, for how long, export and erasure (M10-T08)

BLUEPRINT §14.3: collect little, keep it only as long as needed, and answer a customer who
asks for their data or asks to be forgotten, as if CCPA-style rights apply. Whether they
legally apply to Cassidy's is for the owner's accountant or attorney (Q-52); this note
records the controls, not legal advice. Design: ADR-0013.

## Where customer data lives (hub)

| Data | Where | Linked by | Erase does | Retention default |
|---|---|---|---|---|
| Name, private notes | `customers` | id | delete | kept until erased (owner, Q-52) |
| Phones | `customer_contacts` | customer_id | delete | with the profile |
| Addresses, delivery instructions | `customer_addresses` | customer_id | delete | with the profile |
| VIP / no-delivery flags | `customer_preferences` | customer_id | delete | with the profile |
| Name, phone, address, map position, order note, as used on an order | `order_revisions.snapshot`, `order_events.payload`, `production_events.payload` (append-only), `delivery_run_stops.resolved_snapshot` | order → customer id | redact (ADR-0013) | kept with the order: sales records are kept indefinitely (owner, Q-52) |
| Link from an order | `orders.customer_id` | customer id | cleared | — |
| Stored ticket copies (order note; AI caller first name) | `print_jobs.document` | ticket → order | replaced by a "cleared" stub | — |
| AI caller name and phone (the phone stored as +1…) | `ai_order_requests` | order, phone | cleared; their AI orders without a customer are redacted too | 90 days, then cleared |
| Caller-ID log | `incoming_calls.caller` | phone | deleted (matching phones) | 90 days |
| Map lookups for an address | `geocode_cache` | hash of the address | deleted (the profile's addresses) | stale lookups deleted once no customer has the address (a stale one is the offline fallback) |
| Answers kept for safe retries | `idempotency_keys.response_body` | order | the ones naming the customer deleted | deleted after expiry (24 h) |
| Audit trail | `audit_logs` | customer id only (no names or numbers) | kept | kept |
| Backups | `backups/*.dump`, off-site copies | — | re-applied after a restore (`privacy_erasures`) | 288 local, 30 off-site |
| Hub logs | log files | — | — | customer, caller, phone, address, note, notes and instructions keys are redacted before writing |

Not on the hub: a terminal's unsent customer save or open order (browser storage) until it
is sent; paper tickets.

Not covered by erasure (free text staff type): reasons for a delivery failure, a reprint or a
cancellation, and cooking notes on lines. An AI order's note ("AI phone order for <first name>")
stays with the order like any order note, until the customer is erased. A ticket still waiting to
print when the customer is erased keeps its copy (erasure is refused while their orders are open,
so this is rare).

## Export (owner or manager)

Admin → Customers → the customer → **Download their data**: one JSON file with the profile, phones,
addresses and flags, every order linked to them (number, business date, status, total and
the personal fields recorded on it), and caller-ID and AI-call records with their numbers.
Logged in the audit trail (who, when; not the content).

## Erase (owner or manager)

Admin → Customers → the customer → **Erase customer**, with a reason. Refused while any order
they appear on is in progress, unpaid or disputed (those orders are locked while it runs). An
order that changed customer keeps the other customer's details; only what carries this customer
is redacted. Then, in one transaction: their orders' history
reads "Erased customer" without phone, address, map position or order note (lines, prices,
payments and kitchen records unchanged); the profile, phones, addresses and flags are
deleted; matching caller-ID and AI-call details and their map lookups go; stored ticket
copies are cleared; the erasure is recorded without personal data (`privacy_erasures`, the
audit log, and a copy outside the database). After a restore the hub re-applies the
recorded erasures.

## Retention sweep

The hub runs the sweep daily (and on demand: `pnpm privacy:sweep`). Periods are settings,
defaults above; changing them is the owner's call (Q-52). The sweep never touches orders,
payments or anything financial.
