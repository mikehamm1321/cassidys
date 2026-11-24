# Runbook: a kitchen or receipt printer fails (M10-T09)

For the shift manager. The kitchen screens (KDS) get every ticket whatever happens to the paper,
so the kitchen can keep cooking from the screen while a printer is fixed.

## What staff see

- The **Printer** light in the header turns red (down) or amber (needs attention), with a banner
  under the header. The banner says what is wrong. It starts with the printer's own name as it
  was set up ("Kitchen" below):
  - "Kitchen: Out of paper or cover open", "Cover open", "Offline", "Queue paused", "Printer error" (red);
  - "Kitchen: Paper low", or "N print jobs retrying; check printer and paper" (amber);
  - "N failed, N uncertain print jobs; ask a manager to check paper before retrying" (red);
  - "N print jobs waiting on disabled printers; ask a manager to check routing" (red): tickets
    are addressed to a printer that is turned off;
  - "N tickets waiting to print, the oldest for N minutes ... Check the printer and its paper;
    if every printer is waiting, restart the printing service" (amber, red after a while);
  - "N orders were accepted but not sent to the kitchen: check the order board and send them".
  When more than one is true the banner joins them with "Also:".
- "Printer status unavailable; check the hub connection": the terminal cannot reach the hub
  (see hub-failure.md), not a printer fault.

## What to do

1. **Paper, cover, power, cable.** Fix the printer itself. Jobs that had not started printing
   are retried by the hub on their own, a minute apart at most, for as long as it takes (a
   paper change no longer turns them failed). Meanwhile the light is red with the fault's name
   ("Kitchen: Out of paper or cover open") when the printer reports what is wrong, or amber ("retrying")
   when it does not; it turns green when the tickets go through. A job only fails by itself
   when it can never print as set up (a broken ticket or a printer set up wrong).
   After an **uncertain** job the hub pauses that printer's queue for 15 seconds (longer if it
   happens again, up to 2 minutes) instead of sending the next ticket into the same jam. Other
   printers keep printing. The pause ends at once when the printer reports ready, when you use
   any Print manager action on that printer (check, retry, reprint, test), or when a job is
   moved to it with **Use backup**.
2. **Open the Print manager** (managers and the owner): press the Printer light, or Print manager
   (F10) on the start screen. Every print action asks for a reason (setting or removing this
   terminal's cash drawer does not).
   - **Test print** checks the printer.
   - **Retry job** for a failed or waiting job. It starts its tries again from the beginning.
     Test print and Retry job are greyed out on a printer that is turned off.
   - **Use backup** sends a waiting job to the backup printer, when one is set. Moving one job
     does not end the pause on the jammed printer: move each waiting job, or fix that printer.
   - **Reprint with reason** for a job that was sent or is uncertain. The copy prints
     "** REPRINT **", the reason, and who asked for it and when ("BY: Maria G. 11/23 9:42
     PM"), so the kitchen knows it is not a new order. A second customer receipt is marked
     the same way and is in the back office's activity log ("Receipt printed again").
3. **Uncertain jobs** ("Delivery may have succeeded"): the printer took part of the ticket and then
   stopped answering. **Look at the paper first**: if the ticket is on the rail, press **It
   printed**; if it is not, **Reprint with reason**; if the order no longer needs it (cancelled,
   served, written by hand), **Not needed**. The hub never reprints these by itself, so nothing
   is cooked twice. Once checked, the job stops keeping the light red.
   A **failed** job never reached the printer: **Retry job**, or **Not needed**.
4. **Orders not sent to the kitchen:** open the order board and press **Fire to kitchen** on each.
5. Still down after five minutes: cook from the KDS, and keep taking orders; nothing is lost.

## Known gaps (not built yet)

- Printers and kitchen stations are set up by the installer (M10-T03); there is no settings screen.
- "Out of paper" is only reported by printers that tell the PC (the Windows queue, or network
  printers set up for it); others show "Status unavailable".
- A customer receipt prints only when someone presses **Receipt** (on the open orders board and
  after payment); none prints by itself.

## The register does not open

The cash drawer opens through its printer (the cable from the drawer goes into that printer).

1. Use the key. Money and orders are not affected: the payment is recorded either way.
2. Look at the **Printer** light and that printer: power, cable, paper, cover. The POS asks
   once, within a few seconds; it never opens the drawer later by itself.
3. No **No sale** button on the start screen: this terminal has no drawer set, or its printer
   is turned off (the Print manager then says "No sale stays hidden until it can"). A manager
   sets it at that terminal: **Print manager** (F10), then
   **Set as this terminal's cash drawer** on the right network (TCP) printer. Windows print
   queues cannot open a drawer yet: they could deliver an opening late. To clear the setting,
   press **Remove this terminal's cash drawer**.
4. Still shut with a healthy printer: check the drawer cable at the printer, then call support
   with the time of the press (every request is in the register log with what happened).
