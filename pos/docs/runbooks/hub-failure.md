# Runbook: the hub is down or unreachable

The hub is the mini PC in the shop that runs the order store, pricing, printing
and the WebSocket feed (BLUEPRINT §5, ADR-0001). Terminals keep working
without it for a short while (M3-T13 terminal outbox); this page says what
staff see, what to do, and how the terminals catch up.

## What staff see

- The **Hub** light in the header turns red (no answer) or amber (answers, but
  with errors). The **Internet** and **Printer** lights turn grey ("Unknown",
  "Printer status unavailable; check the hub connection"): the terminal learns
  both from the hub, so they say nothing about the internet or the printers.
- A red banner under the header: **"The hub is not answering. Orders are saved
  on this terminal and sent when it is back."**
- An amber line with the count: **"N changes on this terminal not yet sent to
  the kitchen."** Each tap that could not reach the hub is one change.
- On the ticket, lines the hub has not priced show **—** instead of a price,
  and the totals block says the order is priced when the hub is back. Prices
  only ever come from the hub (ADR-0004); the terminal never guesses.
- **Finish & pay** still works: pick **On hold**, or **Cash** or **Credit**
  if the money is taken, and **Done**. A warning says **"Saved on this terminal,
  not yet sent to the kitchen. The hub is not answering. The order goes out the
  moment it is back."** Nothing has reached the kitchen yet. Cash or Credit taken
  this way stays on every screen as "Payments taken, not recorded" until the hub
  has recorded it.
- **A customer cannot be looked up or saved while the hub is away**, and a pickup
  or dine-in order needs one. So the customer sheet asks for two things instead:
  **Name for the order** and **Phone**, then **Use for this order** (Q-94, owner
  2026-11-23). The ticket shows the name as typed and "Customer change waiting for
  the hub". When the hub is back it finds that customer's file (the phone is on a
  file and the name fits it) or makes a new one, and the order goes out with it.
  Walked in a browser on 2026-11-23: one order made the file, a second with the
  same phone used it.
- **A delivery cannot be finished while the hub is away**: its address has to be
  checked by the hub. Take it as a pickup if the customer agrees, or write it on
  paper until the hub answers.
- The pizza builder still opens; its price panel says the hub is not answering
  and **Next** still adds the pizza.

What keeps working: starting orders, adding and changing lines, finishing a
pickup or dine-in order (into the queue) with its customer chosen earlier or
typed now, the saved menu. What does not: looking up a customer or their
address and history, finishing a delivery, live prices and totals, printing,
the open orders board for other terminals' orders.

## What to do

1. **Check the hub PC**: power, network cable, the hub running. The hub is the Windows
   scheduled task **"CassidysPOS Hub"** (the print service is **"CassidysPOS Printing"**):
   Start menu, **Task Scheduler**, **Task Scheduler Library**; its log is
   `C:\CassidysHub\logs\hub.log`.
2. **Restart the hub, or the PC.** In PowerShell as an administrator, in the release folder
   (for example `cd C:\CassidysPOS`):
   `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Stop`, then
   `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Start` (it waits until
   the hub answers). Restarting the PC also works: both tasks start at boot. Nothing needs to be done on the
   terminals. Within 10 seconds of the hub answering a health probe each
   terminal replays its queue **in order**: start order, each change, submit,
   fire. A toast names each order as it reaches the kitchen
   ("Order #N sent to the kitchen") and the banner count drops to zero (seen on
   2026-11-23: 16 seconds after the hub answered, the light was green, the
   banner gone and the ticket in the print queue).
3. **Money while the hub is away.** Lines added while the hub was away have no
   price until the replay ("—" on the ticket). If you take the money anyway,
   press **Cash taken** or **Credit taken** on the pay sheet: the terminal keeps
   a reminder on every screen until the payment is recorded, and **Open the
   order** on it takes you there once the hub is back.
4. **If the hub cannot come back quickly** (disk failure), restore it from the
   latest backup on spare hardware (`disaster-recovery.md`, step by step). Terminals keep their
   queues until the hub answers again; a restored hub a few minutes old still
   accepts the queued calls, because every order carries the id the terminal
   gave it.

## Why nothing is sent twice

Every queued call keeps the `Idempotency-Key` it was first sent with. The hub
stores one answer per key, so a call whose answer was lost in the outage is
answered from that record on replay instead of being applied again. An order
started while the hub was away carries a device-made id; if the hub already
has that id (an earlier replay got through but the answer did not), it says so
(409 `ORDER_EXISTS`) and the terminal moves on to the order's next call.

Checked on 2026-11-07: hub killed mid-order, a line added and the order sent
while it was down, hub restarted; the order reached the hub once, with one
revision per queued call (the queued revise, submit and fire became revisions
3, 4 and 5 after the draft and the line taken online) and its display number
allocated at submit.

## A stuck order

If the hub refuses a queued call for good (a 4xx, for example a line whose item
was removed from the menu while the hub was away), the banner lists that order
with the hub's message and a **Remove from this terminal** button. Nothing is
dropped on its own:

- The calls the hub already accepted stay on the hub (the order may exist as a
  draft there).
- Read the message. If it is about one line, the simplest fix is to re-enter
  the order from the order-type screen and then remove the stuck one.
- **Remove from this terminal** drops the remaining queued calls for that order
  only. It does not cancel anything on the hub.

## Limits (as of M3)

- A terminal that is itself reloaded keeps its queue and its open order
  (IndexedDB); clearing the browser's site data would lose them.
- Two terminals cannot see each other's queued orders until they reach the hub.
- Scheduled (future) orders queue their submit only; the hub fires them at
  their time (M4-T10).
