# Scheduled orders — M4-T10

Owner decision Q-33 (2026-11-07): the first successful staff PIN sign-in on the
shop's day releases that day's scheduled paper tickets. Since 2026-11-11 "day" is
the business day (the location's cutoff, 04:00 by default), not the calendar day:
an order taken at 11 PM for 12:30 AM the same night is a same-night order, gets no
wall ticket and needs no new sign-in (review r4; lead's reading of Q-33). A Tuesday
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

## Advance tickets for the wall (owner request 2026-11-09)

An order taken for a later day prints a **wall ticket** the moment it is sent, so the shop
knows ahead and can prepare extra dough and help; the day-of ticket above still prints that
morning. The wall ticket:

- leads with **ADVANCE ORDER** and the day and time in large type (`FRI NOV 13`, `5:30 PM`,
  shop time), then the order number, the station, the number of items, every item and the
  order note, and "Prints again on the day, at the first sign-in". No customer name (it
  hangs on a wall; a free-text note can still carry one, so staff keep names out of notes);
- goes to the paper stations the order routes to (`production_tickets.purpose =
  ADVANCE_NOTICE`), never to kitchen screens, kitchen counts or bumpable work;
- is corrected until the day: a change to the food, time or note prints the whole order
  again under **CHANGED: REPLACE THE TICKET ON THE WALL**; a price-only change prints nothing;
  a change that leaves nothing for a station prints **TAKE IT DOWN: NO ITEMS FOR THIS
  STATION** there;
- is taken down when the order stops being for a later day before that day: cancelled
  (**CANCELLED: TAKE IT OFF THE WALL**), or moved to now, moved to today, or started early by
  staff (**TAKE IT OFF THE WALL: ORDER MOVED OR STARTED**);
- on the day, nothing more prints for the wall: the day-of ticket replaces it.

An order for later today gets no wall ticket (its day-of ticket prints at once); an order for
today moved to a later day gets its wall ticket then. Known limits, recorded: such an order's
day-of ticket does not print again on its new day (the older rule: a reschedule prints a
correction, not another original); days are business days, as for the day-of ticket
(Q-33, as read on 2026-11-11); a restore can print a wall ticket twice (harmless). A wall ticket
that cannot print shows as "Wall ticket retrying" on the Scheduled board. Delivery is
the same durable path as the day-of paper (`order.advance_due` commands through the outbox,
latest locked revision, one original per station, reprints only through the print manager).
Every order taken for a later day gets one, on the kitchen printer (owner, Q-50); with a
second paper printer the wall copy should still print once there (revisit if one is added). Evidence: `apps/api/test/advance-ticket-pg.test.ts`,
`packages/printing/test/advance-ticket.test.ts`.

## Durable behavior

- A scheduled time that has already passed (more than a minute ago) is refused when
  the order is sent or an accepted order is re-timed: 422 `SCHEDULE_IN_PAST` (risk R-05).
  A draft may hold one while it is being fixed. Since Q-27 (2026-11-23) the menu has the
  shop's hours: a website or phone-agent order for a time the shop is closed is refused; a
  staff order is not (the order screen warns, Q-95).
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
