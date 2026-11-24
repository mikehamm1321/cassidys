# First test with a real printer (POSBANK A11 Prime)

Written 2026-11-23 for the owner's first test at home: a PC as the hub, a laptop as a second
terminal, and a POSBANK A11 Prime receipt printer. No real printer has been connected to this
system before; every print test so far used a fake one. What goes wrong here is a finding to
write down, not a failure.

What is known about the A11 Prime, and what is not, is in
`docs/discovery/POSBANK_A11_PRINTER.md`. Most of it is **not confirmed**: its two manuals (the
user manual and the command manual, both on the driver CD) could not be read from where this
was written.

## What you need to know first

- **Practice mode does not print by itself.** `Start-Cassidys-POS.cmd` starts the hub and the
  screens, with one printer that is switched off: tickets wait in the print queue. Printing
  needs the print service. At the shop the installer sets it up (`scripts\hub\install.ps1`,
  `docs/runbooks/hub-install.md`); at home, start it by hand (below).
- **The A11 prints 42 characters a line, not 48** (POSBANK's product page: 180 dpi, Font A 42
  a line). Its entry in the printers file needs `"columns": 42, "widthDots": 504`, or every
  full line wraps.
- **USB works only on the hub PC**, through the printer's Windows queue. A printer on a network
  cable works from anywhere on the network, on port 9100.
- **The cash drawer opens only on a network (Ethernet) printer.** On USB the system refuses to
  open it, on purpose: Windows can hold a drawer command and deliver it late, with nobody at
  the drawer. For the drawer, plug the printer into the network.
- **The printer's language.** The system sends Epson-style commands (profile `escpos`) or
  Star's (`star-line`, `starprnt`, `star-graphic`). The A11 is expected to take `escpos`;
  that is the first thing this test settles. If the page prints as rows of odd characters,
  the printer is in another mode (some POSBANK models choose it by a switch on the bottom):
  write down what printed and stop.

## At home: the printer on the practice hub

1. Start the practice hub as usual (`Start-Cassidys-POS.cmd`).
2. Copy `packages\database\seed\home-one-printer.example.json` to `home-one-printer.json`
   in the project folder. It has one printer, the A11, and points the shop's three stations
   (Appetizers, Make line, Drivers) at it. **USB:** put the printer's exact name from Windows,
   Printers & scanners, in `"queueName"`. **Network cable:** replace `"transport"` and
   `"queueName"` with `"transport": "TCP", "host": "<the address on its self-test page>"`.
3. In a command window in the project folder, load it:
   `pnpm hub:setup printers --file home-one-printer.json`
4. In the same window, start the print service and leave it running:
   `pnpm --filter @cassidys/service-hardware start`
   (the first time it builds a small Windows helper that hands the bytes to the printer's
   queue; this has not been run on a real Windows PC with a real printer before).
5. Tickets already waiting from earlier practice orders may print now. That is the queue
   doing its job.

At the shop, the same file format is loaded once after the installer (hub-install runbook,
"printers"), with one entry for each printer; `shop-hardware.example.json` is the shop's.

## Settings to try when a step goes wrong

These go in the printer's entry in the printers file (hub-install runbook has the full
list). Load the file again after a change.

- The paper is cut through the text, or with too much blank paper: `"feedLines"` (0 to 12;
  the usual is 4).
- The paper is not cut, or is cut right through when you want it to hang: `"cut": "full"`,
  `"partial"` or `"none"`.
- The drawer does not open (network cable only): `"drawer": { "pin": 5, "onMs": 50,
  "offMs": 500 }` tries the other pin; the A11's manual says which pin and how long.
- The terminal should say "out of paper" by itself (network cable only): `"statusCheck":
  true`. If tickets then stop printing, the printer does not answer the question the way
  Epson's do: take it out again and note it.

## The test, in order

Write down the answer to each; a photo of the paper is the best record.

1. **The printer by itself.** Its self-test page (see its user manual) prints. Note the paper
   width and, on Ethernet, the address it shows.
2. **Windows sees it (USB).** It is listed in Printers & scanners. Note the queue's exact name.
3. **Test print.** On a terminal, sign in as a manager, press the Printer light (or F10), then
   **Test print** on the printer. Does a page come out? Is the text readable, or odd characters?
   Does the paper cut?
4. **A kitchen ticket.** Send an order with a pizza. Are the lines the right width (no line
   wrapped or cut off at the edge)? Is the large text large?
5. **A receipt.** Print a customer receipt from the order. Do the totals line up on the right?
6. **Out of paper.** Open the cover, then take the paper out, and send a ticket each time. What
   does the Printer light on the terminal say? (On USB it can only say what Windows knows.)
7. **Printer off.** Switch it off, send two tickets, switch it on. Do both print, once each?
8. **The drawer (Ethernet only).** With a drawer on the printer's drawer port, and that printer
   set as the terminal's cash drawer in the Print manager, record a Cash payment. Does the
   drawer open at once?
9. **The laptop.** Pair it as a second terminal and send an order from it. Does the ticket
   print on the hub's printer?

## What to send back

The printer's two manuals (PDF), the photos, and for each step: worked, or what happened
instead. With the command manual the unknowns in the discovery note can be settled without
guessing: the drawer's pin and pulse, the cut command, what the printer reports when the paper
runs out, and its line width.

## Results, 2026-11-23 (the owner's PC at home, the A11 on a network cable)

Done by a session on the owner's PC with the owner at the printer, from
`docs/runbooks/printer-handoff.md`. Hub at `9e81fef`. The owner looked at every page; no
photos were taken.

**How it was connected.** Not USB. Windows on this PC has no queue, no driver and no record of
a USB printer for the A11 (the only queues are "Microsoft Print to PDF" and "OneNote
(Desktop)"), and plugging in gave no device. The owner connected the printer's Ethernet port
straight to the PC's network socket with one cable: the PC's socket is fixed at
`192.168.192.10/24` (left from the home test of 11 November), the printer's self-test page
says `192.168.192.123`, and it answers on port 9100. So the printers file entry was:

```json
{
  "name": "A11 home test",
  "profile": "escpos",
  "transport": "TCP",
  "host": "192.168.192.123",
  "port": 9100,
  "columns": 42,
  "widthDots": 504,
  "statusCheck": true
}
```

No `cut`, `feedLines` or `drawer` setting was needed: the defaults cut cleanly, clear of the
text. The practice database already had this printer from 11 November (with 512 dots; only
the `star-graphic` picture mode reads that number).

| Step | Result |
|---|---|
| 1. Self-test page | Printed. The owner read the address from it (`192.168.192.123`); the rest of the page was not written down. Asked over the network, the printer says: maker `POSBANK`, model `A11 PRIME`, firmware `V02.04 STB 070622`, code page `PC437` |
| 2. Windows sees it (USB) | Not applicable: no USB queue on this PC. The Windows helper (`RawPrinter`) built without an error when the print service started, but nothing was printed through it. **USB printing is still untested** |
| A waiting ticket | A practice ticket queued since 14 November printed as soon as the print service started: readable |
| 3. Test print | Printed, readable, cut |
| 4. Kitchen ticket | Order #1, one Extra Large Combination (eight toppings), pickup. Lines the right width at 42, none wrapped or cut off, large text large, cut clean. It printed twice because the practice database still has the station "Home test kitchen" from 11 November beside the new "Make line", both on this printer: practice data, not a fault |
| 5. Receipt | First press refused: "No receipt printer is set up for this terminal. A manager sets it in Printers." A terminal prints receipts on the printer set as its cash drawer (Print manager, "Set as this terminal's cash drawer"). After that: printed, totals lined up on the right, cut clean |
| 6. Cover open, then paper out | Both worked the same way. Within about 10 to 20 seconds the terminal showed "A11 home test: Out of paper" and a red Printer light by itself. A ticket sent meanwhile stayed QUEUED (`PRINTER_PAPER_OUT`), was retried, and printed once after the cover was closed (66 seconds after it was sent) or the roll was back (64 seconds). **The A11 gives the same answer for an open cover and an empty roll**, so the terminal says "Out of paper" for both |
| 7. Printer off | The terminal showed the printer's status as unavailable (state UNKNOWN) within about 10 seconds. Two tickets sent while it was off stayed QUEUED (`PRINTER_UNKNOWN`), the second behind the first. After power returned the printer was Ready at 8:25:02 PM and both went out at 8:25:45 PM, in order, once each. Neither was ever marked sent while the printer was off (the handoff's "known gap" is about USB through Windows and does not happen on the network) |
| 8. The drawer | Not tested: no drawer was connected, and none was opened |
| 9. The laptop | Not tested: the practice hub started by `Start-Cassidys-POS.cmd` listens on this PC only (`127.0.0.1`) |

**What the printer answers when asked for its status** (`DLE EOT 1`, `2`, `3`, `4`; one byte
each): ready `16 12 12 12`; cover open `1E 32 12 72`; no paper with the cover closed
`1E 32 12 72`. The POS's reading of these (`services/hardware/src/status.ts`) is right for
ready and for no paper. The cover bit (4 in the second byte) is never set.

**Found, not changed** (also in the risk register, "The printer bench test"):

- **One sign-in took 15 seconds (R-102).** The owner's first sign-in after the hub started was
  received at 8:09:40 PM and answered after 8:09:55 PM; the screen had given up and said
  "Cannot reach the hub". The hub did sign him in and opened the kitchen day. Two later
  sign-ins took 0.15 and 0.06 seconds, the second one straight after a hub restart. Cause not
  found.
- **"Out of paper" also means "cover open" on the A11 (R-103).** The wording could say both.
- **A held ticket waits out its pause after the printer is back (R-104).** The pause between
  tries grows to a minute at most; after power returned the tickets waited 43 more seconds.
- **The printer talks to one program at a time.** While a test script held a connection, the
  print service's own status question got no clean answer and the terminal showed "Unknown"
  for one 10-second round (twice). Nothing else should talk to a shop printer's port 9100.
- **The manuals were not found.** No PDF on this PC; the only POSBANK file is
  `Downloads\Software_Posbank_A11_Prime_Windows_Driver_V1.1.2.zip` (one installer, from
  posbank.com on 11 November, never run, SHA256
  `cd5d30d042a9188d3f4c72814df248b77d6c6330349276990d6602efd0e49eb1`). `docs/hardware/` was not
  made. The drawer's pin and pulse still need the command manual or a drawer on the bench.
