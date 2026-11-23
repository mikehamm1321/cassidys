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
