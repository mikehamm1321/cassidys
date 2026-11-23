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

- **Practice mode does not print.** `Start-Cassidys-POS.cmd` starts the hub and the screens,
  with one printer that is switched off: tickets wait in the print queue. Printing needs the
  print service, which the installer sets up (`scripts\hub\install.ps1`,
  `docs/runbooks/hub-install.md`).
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

## The printers file

After the installer, the hub's printers come from one file (hub-install runbook, "printers").
For one A11 on USB, where `POSBANK A11` is the queue's exact name in Windows, Printers &
scanners:

```json
{
  "printers": [
    { "name": "Counter", "profile": "escpos", "transport": "WINDOWS", "queueName": "POSBANK A11" }
  ],
  "stations": [
    { "name": "Pizza line", "mode": "PAPER", "printer": "Counter", "routes": [{ "type": "ALL" }] }
  ]
}
```

For the same printer on a network cable, with the address printed on its self-test page:

```json
{ "name": "Counter", "profile": "escpos", "transport": "TCP", "host": "192.168.1.50" }
```

Load it with `pnpm hub:setup printers --file printers.json`. Load the menu first
(`pnpm hub:setup menu`): the routes name its categories.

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
