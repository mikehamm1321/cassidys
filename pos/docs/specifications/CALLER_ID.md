# Caller ID — M5-T06

## Scope and gates

Build the hub's durable incoming-call inbox and POS customer screen pop using a
synthetic development source. The real phone stack, line routing and USB hardware
are unknown (Q-12). No Twilio account, webhook, paid service, live line or USB device
is activated. The simulator is unavailable in production and requires existing
staff/device-management plus customer-view permissions. Actual bridge credentials
and adapter verification are T06c after the owner's phone-system decision.

## Contract and storage

Each source event has a bounded stable external ID, line label, occurrence time,
and caller presentation: NUMBER, WITHHELD or UNAVAILABLE. Only NUMBER carries a
phone, normalized with the existing offline CRM normalizer; no ownership claim.
No audio, card data, addresses or arbitrary provider payload enters this contract.

The immutable local inbox deduplicates location/source/external ID. An identical
retry returns the same record; different content with that ID conflicts. Inbox
insert and outbox notification commit together. The realtime payload contains only
a call ID, never phone/name. Authenticated CUSTOMER_VIEW REST reads return current
exact-number customer matches; shared numbers remain multiple explicit choices.
Caller ID never silently attaches a customer, creates an order or proves identity.

Recent alerts expire five minutes after the occurrence time, preventing old replay
from appearing as a new call; this is an engineering UI default, not data deletion.
Future timestamps more than 60 seconds ahead are refused. Records stay durable for
reconnect and later retention policy (M10). Location scopes apply to inbox, matches,
idempotency and realtime. Tests cover duplicates/concurrency, unknown/withheld,
exact shared-number matching, permissions/isolation, stale events and clean payloads.

`POST /v1/integrations/caller-id` is registered only outside production. It requires
DEVICE_REGISTER and CUSTOMER_VIEW plus Idempotency-Key. Both permissions are checked
before HTTP replay. Source is fixed to SIMULATOR; body fields are `externalId`,
`lineLabel`, `occurredAt` and `caller`. NUMBER phones accept formatted input and
normalize locally. WITHHELD/UNAVAILABLE reject phone fields. Source IDs must be
stable across retries; changing content under one source ID returns409.

`GET /v1/calls/recent` returns at most20 unexpired records plus `truncated`.
`GET /v1/calls/:id` returns the immutable call and up to20 current exact-number
customer summaries (`id`, `name`, `version`), again with `truncated`. Both require
CUSTOMER_VIEW. Match summaries exclude notes, addresses and other phone numbers.
Call IDs in `calls.<locationId>` notifications are opaque; REST resolves the data.

Migration2026110805 adds `incoming_calls`, with a location/source/external-ID unique
constraint and recent-call index. A concurrent retry waits for the winning insert;
the losing transaction then compares canonical content. Inbox and outbox writes
commit together. Immediate permission revocation is verified: the former role-map
cache was removed so each staff request consults the small local role table.

## POS plan

Show incoming-call customer matches without interrupting pizza building or changing
the open ticket. Staff explicitly open the customer picker and select whom to use.
Recover recent calls over REST after reconnect. Actual caller-ID/provider behavior
remains unverified until T06c; simulated end-to-end browser verification is T06b.
