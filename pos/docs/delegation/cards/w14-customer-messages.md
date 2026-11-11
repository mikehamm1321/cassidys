# TASK CARD w14: M8-T07 messages to the customer about their order (module, fake provider)

Worker id: `w14` · Worktree: `C:\Dev\cassidys-wt\w14` · Migration: `2026111018_customer_messages.ts`

## Objective

When the shop accepts or cannot take a web order, the customer should get a text message,
if they asked for one. No provider has been chosen and no account exists (that is the
owner's decision and spending), so build the whole thing **to a boundary with a fake
provider**: a durable, idempotent message queue on the hub, templates, consent, and a
sender that a real provider can be plugged into later. BLUEPRINT M8-T07: "Order status page
+ SMS/email confirmations (opt-in rules)". The status page exists already.

**You do not wire it into the order flow.** The lead calls your `enqueue` from the online
intake afterwards. Build and test the module on its own.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/specifications/ONLINE_ORDERING.md`, `docs/security/PRIVACY.md` (retention, erasure),
  `docs/OPEN_QUESTIONS.md` (search `SMS`, `consent`, `Q-52`)
- `.claude/skills/local-first-pos/SKILL.md` (durable, idempotent queues; internet loss)
- A queue to copy the shape of: the print queue or the outbox
  (`packages/database/src/outbox/`), and how web order contacts are kept and erased
  (`ai_order_requests`, `packages/database/src/customers/privacy.ts`)

## You own

- `packages/database/migrations/2026111018_customer_messages.ts` (new)
- `packages/contracts/src/customer-message.ts` (new), `packages/domain/src/messages/**` (new),
  `packages/database/src/messages/**` (new), `apps/api/src/messages/**` (new), tests
- One export line each at the end of `packages/contracts/src/index.ts`,
  `packages/domain/src/index.ts`, `packages/database/src/index.ts`; your table types at the
  end of `Database` in `packages/database/src/schema.ts` (you are the only worker editing
  these four files in this wave)
- In `packages/database/src/customers/privacy.ts`: only the lines so erasure, export and the
  retention sweep cover your rows

## Build

1. **Templates** (pure functions, plain text, at most 160 characters each, no links except
   none at all for now): accepted for pickup ("Cassidy's Pizza: order #41 is in. Pay $18.42
   at pickup."), accepted for delivery, accepted for a later time, could not take the order
   (with the shop's phone). The shop's name and phone are parameters. Amounts from integer
   cents. Never a name, an address or an item list in a message.
2. **Consent:** a message is queued only with an explicit opt-in for that order (a boolean
   the caller passes, recorded with the row: who it was for is the order, not a marketing
   list). No opt-in, no row. US numbers in E.164 only.
3. **Queue table:** one row per (order, kind): the database refuses a second one. Fields:
   order id, kind, phone, body, status (QUEUED, SENDING, SENT, FAILED, EXPIRED), attempts,
   next try, provider message id, error code (never the provider's raw text if it could
   hold the phone). A message not sent within 15 minutes of being queued EXPIRES: a late
   "your order is in" is worse than none.
4. **Sender:** `MessageProvider` interface (`send({to, body, idempotencyKey})`), a
   `FakeProvider` for tests and development (records what it was asked; can be told to fail,
   time out or be slow), and a loop that claims due rows (`FOR UPDATE SKIP LOCKED`), sends
   with the row id as the idempotency key, backs off (5 s, 15 s, 45 s, then every minute),
   and survives a crash between send and mark (the same key goes out again; the provider
   dedupes). Two hubs running the loop never send one row twice.
5. **Off by default:** a setting (`locations.settings.customerMessages = {enabled:false}`)
   and no provider configured means `enqueue` writes nothing and says why.
6. **Privacy:** rows hold a phone number: cleared by customer erasure (by phone), listed in
   the export, and deleted by the retention sweep after 30 days. Nothing with a phone or a
   body goes to the log.

Out of scope: any real provider or account, email, marketing messages, wiring into the
intake, the storefront's opt-in checkbox, an admin screen.

## Done when

- Tests: no opt-in or switched off writes nothing; one row per order and kind under two
  concurrent enqueues; each template's exact text and its length; the loop with the fake
  clock (success, failure with backoff, expiry at 15 minutes, crash between send and mark
  resends with the same key, two loops at once send once); erasure, export and sweep; no
  phone or body in any log line (capture the logger).
- `node scripts/dev/check-pkg.mjs contracts domain database app-api` passes.
- Report: the exact `enqueue` signature the lead should call, and what the owner must
  decide before a real provider is chosen.
