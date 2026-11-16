# Automatic delivery assignment

Owner, 2026-11-14: "do research on how the best systems batch and organize deliveries, then
apply it to our current system so that drivers simply get assigned deliveries and it shows up
on their phone. Include a way to manually change it."

This sits on top of `DISPATCH.md` (runs, departure, delivery, return) and `DRIVER_SHIFTS.md`.
Nothing in those changes: leaving with an assigned run is the existing DEPART with every one
of its checks.

## What the research found

No pizza chain or POS vendor publishes its grouping rules (Domino's, Papa Johns, FoodTec,
HungerRush, Thrive, Square: nothing usable). What is documented is one shape, shared by
SpeedLine, Lunchbox, Toast, Onfleet, Nash and DoorDash's engineering posts:

- a board of drivers who are **in** or **out**; only an in driver is given orders;
- the next run goes to the driver back at the shop longest (first in, first out);
- a **cap** on orders per driver (DoorDash ran with two per driver in 2018-19; Onfleet and
  Nash expose the cap as a setting);
- orders ride together only when they lie the same way and no promised time is broken
  (Onfleet drops a stop that cannot meet its window and leaves it to the dispatcher);
- a manager can **reassign** an order or put it **back in the pool** by hand, and every such
  change is logged.

The numbers below are our own defaults, not published facts. They should be tuned against a
few real Fridays. The brief with sources is kept with the session notes
(`delivery-batching-research.md`).

## The rules

The planner is `planDispatch` in `packages/domain/src/delivery/plan-dispatch.ts`: pure,
deterministic, straight-line distances only (it needs no internet and no map provider).

1. **Which orders.** Delivery orders the kitchen has (being made or ready) that are not out
   with a driver. An order nobody has marked Ready counts as up once `kitchenMinutes`
   (default 15) have passed since it was fired, so the shop does not have to press Ready for
   a driver to be given it.
2. **The line.** Drivers on an open shift, marked available, not on a run and not settled.
   The one waiting at the shop longest is first: counted from the latest of clocking in,
   returning from a run, and coming back from unavailable (a driver back from a break joins
   the end of the line).
3. **Grouping.** Most urgent order first (promised time, then order number). Another order
   rides with it only when it is within `maxSpreadMeters` (2 km), lies the same way from the
   shop (at most 90 degrees apart) and the run has fewer than `maxStops` (3). These three are
   the route-suggestion settings; the two features share them.
4. **The time guard.** A shared run must not push any stop past its promised time, judged at
   `averageSpeedKmh` (30, straight line) with `minutesPerStop` (3) at each door. A stop that
   would be late even going straight there alone is not the group's doing. A late order goes
   alone, first, and nothing joins it.
5. **Waiting for a partner.** Ready food waits for a partner still in the oven only while
   its own time on the rack plus the partner's remaining time stays within `maxWaitMinutes`
   (6). Food still being made never holds a driver by itself.
6. **Drop order.** The shortest drive from the shop through the stops.
7. **Stability.** A run a driver has been shown keeps its ready orders, its driver and its
   order of drops. A stop still being made is let go when the run's ready food cannot wait
   for it, and a planned run with nothing ready in it is given up (rule 5); such a stop may
   then ride with a driver who can wait for it. The planner only adds a new order that lies the same way (then re-sorts the
   drops), removes an order that is gone, and gives the run up when its driver is no longer
   at the shop. An address with no known position is never grouped: it goes alone.
8. **Hands off.** A run a manager changed is **locked**: the planner neither adds to it nor
   reorders it. A **held** order is never assigned.

With no stored positions (Q-68) every order goes alone: drivers are still assigned in turn,
there is just no batching.

## What staff see

- **Driver's phone** (`/driver/`): "Your next run" with the stops in order, each with the
  address, a map link, what to collect and whether the order is marked ready; **Start run**.
  If a stop is not marked ready the driver confirms the food is in the bag, and starting
  marks it ready. With nothing assigned: the driver's place in line. The phone buzzes when a
  run appears or changes.
- **Dispatch board** (POS): the line of drivers with their planned runs, and the orders
  waiting with the reason (no driver, still being made, held). A manager can move an order
  to another driver, change the drop order, hold an order, release it, lock or unlock a run,
  start a run for a driver, and plan again now. Picking orders and a driver by hand and
  pressing Depart still works and always wins.

## Data and API

- Tables (migration `2026111403`): `delivery_plans` (one per shift, version only goes up),
  `delivery_plan_stops`, `delivery_plan_holds`, `delivery_plan_events` (append-only; ids
  only, never a name, phone or address).
- Settings: `locations.settings.autoDispatch` (`AutoDispatchSettingsSchema`); grouping
  limits and the shop's position in `locations.settings.routeSuggestions`.
- `GET /v1/dispatch/plan`: the board (dispatch board rights).
- `GET /v1/dispatch/mine`: `{ active, next, line }` for the signed-in driver only.
- `POST /v1/dispatch/plan-commands` (idempotent): `ASSIGN`, `HOLD`, `RELEASE`, `REORDER`,
  `LOCK`, `UNLOCK`, `REPLAN` need `DELIVERY_RUN_MANAGE`; `START` is the plan's own driver or
  a manager.
- The planner runs on the hub after every dispatch, shift and plan command and on a short
  timer. Each change publishes `dispatch.changed` so phones and boards re-read.

## Edge cases the hub handles

- An order that leaves a planned run (cancelled, changed to pickup, sent out by hand) is not
  shown on that run from that moment, and Start run leaves with the stops that remain.
- Switching the feature off clears every planned run, lock and hold, so nothing stale comes
  back when it is switched on again.
- Start run is three steps (mark confirmed food ready, depart, clear the plan). A lost reply
  or a crash between them is finished by pressing Start run again: the run leaves once.
- A manager's change that lands in the instant a driver is leaving loses to the departure;
  the board shows the run on the road and the planner clears what is left.
- A driver's phone gets a 403 only when the run is truly another driver's; anything else
  that changed is "Your run changed. Check it again."

## Signing in on the phone

A driver signed in on a paired driver phone stays signed in through 15 minutes without a
touch (owner, 2026-11-14), so a new run can be read without the PIN each time. Anyone else on
that phone, and a driver on a shop terminal, keeps the two minutes of a shared terminal.

## Limits

- Phones reach the hub only on the shop's network (ADR-0015): a run shows up while the
  driver is at the shop, which is when it is needed. On the road the driver's taps are kept
  on the phone and sent on return, as before.
- Straight-line distance is not road distance; a river or freeway between two addresses is
  invisible to the planner. That is what the manual changes are for.
- Customer details reach only the assigned driver's phone and leave it when the stop is
  delivered, as before.
