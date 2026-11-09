# Scheduled orders — M4-T10

Owner decision Q-33 (2026-11-07): the first successful staff PIN sign-in on the
shop's local calendar day releases that day's scheduled paper tickets. A Tuesday
order for Friday prints Friday morning. Leaving the hub on overnight does not
open the next day. A failed PIN or restoring an existing session does not open it.
Orders entered later on an already-open day release immediately. Overdue accepted
or active orders are included at the next sign-in; the original requested date and
time remain prominently printed.

There is one original paper ticket per routed paper station. KDS activates at
the requested time minus the hub's configured preparation lead, without another
automatic paper copy. `SCHEDULE_PREP_LEAD_MINUTES` defaults to **15 minutes for
development**, pending the owner's actual timing policy. The value is stored in
each queued command; changing configuration does not silently retime existing
commands. Editing a scheduled order queues a command for its new revision.

## Durable behavior

- A scheduled time that has already passed (more than a minute ago) is refused when
  the order is sent or an accepted order is re-timed: 422 `SCHEDULE_IN_PAST` (risk R-05).
  A draft may hold one while it is being fixed. Closing-time checks wait on store hours
  (Q-27).
- Daily openings and their paper commands commit together. A unique location/date
  key serializes simultaneous sign-ins. Each subsequent order revision queues its
  own paper check, so a concurrent submit cannot be missed by opening.
- Morning paper uses `production_tickets.purpose = SCHEDULED_PAPER`; preparation
  uses `PRODUCTION`. KDS reads and accepts actions only for production tickets.
  Morning paper cannot inflate all-day counts or become bumpable work.
- Paper release locks the order and reads its latest revision. A delayed command
  cannot revive a cancelled order or print an outdated item list. Repeated commands
  compare the durable station snapshot and do not create another original job.
- Edits after morning release produce marked MODIFIED tickets; cancellations
  produce CANCELLED tickets. Rescheduling an already-printed order prints its new
  requested date/time as a correction; it does not produce another original on
  that new day. Cancelling before the morning release produces no paper.
- Timed activation carries the outbox ID in `OrderFired.scheduledFireKey` and uses
  optimistic order revision checks. Rescheduled/cancelled jobs become harmless
  no-ops. Startup reconciles pre-existing accepted orders without replacing
  pending, retrying or failed commands. No totals are recalculated at activation.
- All physical delivery still uses the existing print queue: SENT means transport
  completion, UNKNOWN means staff must reconcile possible delivery. Preparation
  activation never replays an UNKNOWN morning ticket. Reprints remain explicit,
  reasoned print-manager actions.

## Staff screens and recovery

The Scheduled board filters on the hub before its page limit and orders by requested
time. It shows full dates, preparation start times and scheduling failures using
the shop timezone. Old in-flight list responses cannot overwrite a newer filter.
Paper transport failures appear in the print manager; routing failures before a
print job exists appear on the order board. Durable commands retry with backoff;
exhausted commands remain in the outbox with a visible needs-attention warning.
The general dead-letter operations console remains M6/M10; such a command requires
repairing its cause and replaying the same durable command, never fabricating a
replacement paper delivery. Real printer compatibility remains M4-T05/Q-08.

The hub performs no physical printing without configured paper stations. No real
station routing or printer address was installed by this task (Q-16/Q-08).

## Evidence

`apps/api/test/scheduled-pg.test.ts` uses fake time and isolated PostgreSQL for due
boundaries, obsolete revisions, cancellation, restart, concurrency, missing-job
backfill, Tuesday-to-Friday opening, repeated sign-ins, UNKNOWN print outcomes,
corrections, calendar-day versus business-day cutoff, DST, later same-day orders,
failed PINs and routing recovery. Ticket layout has a scheduled-date snapshot.
POS tests cover server filters, visible timing/errors and stale responses.

Live development hub: synthetic order #11, Friday November 13 at 5:30 p.m., kitchen
start 5:15 p.m.; Scheduled filter and detail checked at 1024×768. The date fits on
one line, the target is 56px tall, and there is no horizontal page overflow.
Screenshot: `logs/m4-scheduled-board.png`. The older browser date-input automation
did not populate its native datetime widget; the scheduled fixture was therefore
created through the existing development API helper. This is not a claim that the
future-entry widget was newly verified end to end. The fixture is cancelled after
verification, retaining all audit records.
