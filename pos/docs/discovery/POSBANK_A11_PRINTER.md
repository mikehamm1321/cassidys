# POSBANK A11 Prime printer: discovery brief

Date: 2026-11-23. Status: PARTIAL. I could not open any POSBANK manual page.

## Confirmed on the printer itself (bench test, 2026-11-23)

The owner's A11 Prime was tested from the practice hub on his PC over a network cable; the
steps and results are in `docs/runbooks/printer-bench-test.md`, "Results, 2026-11-23". What
that settles, by asking the printer and by looking at the paper:

| Item | Confirmed |
|---|---|
| Command set | Takes the POS's `escpos` profile as it is: text, bold, large text, alignment and the cut all print correctly. It answers Epson's identity question (`GS I`): type bytes `20`, `02`, `63`; firmware `V02.04 STB 070622`; maker `POSBANK`; model `A11 PRIME`; code page `PC437` |
| Line width | 42 characters of Font A, as the product page says: an eight-topping kitchen ticket and a receipt fit with no wrapped line |
| Cut and feed | The POS's defaults (partial cut after four lines) cut cleanly, clear of the text. No `cut` or `feedLines` setting needed |
| Ethernet | Port 9100, raw. This printer is set to the fixed address `192.168.192.123` (its self-test page); its network card's address starts `00-15-94`. It serves one connection at a time |
| Status (`DLE EOT 1`, `2`, `3`, `4`) | Ready: `16 12 12 12`. Cover open: `1E 32 12 72`. No paper, cover closed: `1E 32 12 72`. So `"statusCheck": true` works on the network, and an open cover and an empty roll cannot be told apart (the cover bit is never set) |
| Windows on the owner's PC | No queue, no driver, no USB device for it. The driver installer is in his Downloads, never run |

**Still not known:** the drawer's pin and pulse (no drawer was connected), code pages other
than PC437 and how to select them, logos, and everything about USB through a Windows queue.
The two manuals are still behind POSBANK's member login; none is on the owner's PC.

## Confirmed from POSBANK's own product page (read by the lead, 2026-11-23)

Source: https://posbank.com/trans_hardware/a11-pos-printer.php?trans=usa (the A11's page; the
Prime shares its command manual with the A11 Standard). The page's specification table says:

| Item | What the page says |
|---|---|
| Resolution | 180 dpi (7 dots/mm) |
| Print width | 54 mm (58 mm paper), 74 mm (80 mm paper) |
| Fonts | Font A 12 x 24 dots, Font B 9 x 17, Font C 9 x 24 |
| **Characters per line** | **Font A 42**, Font B 56, Font C 56 |
| Speed, method | 250 mm/s, direct thermal, auto cutter, drop-in paper |
| Interfaces | Serial x 1 (RJ-45), USB 2.0 x 1, Ethernet x 1 (10/100M); Wi-Fi + Bluetooth is an option |
| Drivers | Windows, OPOS, JPOS, Linux CUPS, Mac, "Virtual COM USB/Ethernet", a utility program |
| Sensors | Paper end, cover open, black mark, partition |
| Drawer | 1 port |
| Power | Adapter 24 V, 2.5 A |

**What this changes for the POS.** The POS assumes 48 characters per line and 576 dots (an
Epson-style 203 dpi printer) unless a printer says otherwise. The A11 is **42 characters** and
about **504 dots** (42 x 12; 74 mm x 7 dots is 518). So in the printers file the A11 needs
`"columns": 42, "widthDots": 504`; with 48 every full line would wrap onto a second line.
`packages/database/seed/home-one-printer.example.json` has them.

**Still not known** (the manuals are behind a member login on POSBANK's download page, and the
two manual sites refused or had no page): whether it takes Epson's commands as they are (the
command set is not named on the page), the cut command, the drawer's pin and pulse, the
status bytes, the Ethernet default address, and the Windows queue's name. The first test
print settles the first; the owner's driver CD has both manuals.

## Read this first: why most answers are UNCONFIRMED

- The research session could not reach posbank.com, manuals.online or manualmachine.com. Fetches failed with "host not allowed" (DNS failure).
- Everything below comes from web-search result summaries only. I read no manual page myself.
- Marks used: CONFIRMED-SNIPPET means a search summary quoted a source. UNCONFIRMED means no source gave it. INFERENCE means my own reasoning.
- To finish this: allow posbank.com, manuals.online and manualmachine.com in the session network settings. Then open the two manuals in the sources list: the A11 Prime Command Manual and the A11 Prime User Manual.

## Direct answer

- The A11 Prime has a POSBANK command manual shared with the A11 Standard. Whether it is ESC/POS compatible, and which commands it supports, is UNCONFIRMED. The only command seen in a snippet is DLE EOT n with n = 1 to 4, which is an ESC/POS-style command.
- Ethernet is documented in the Prime user manual's table of contents. The A11 Prime default IP, DHCP behaviour and raw port are UNCONFIRMED. The sibling A8 Prime manual gives 192.168.10.10, mask 255.255.255.0, port 9100. That is a hint only.
- The Windows driver, COM port or USB class behaviour, drawer pin and pulse times, and the paper-out status bytes are all UNCONFIRMED.

## Q1. Model naming, paper, resolution, cutter

| Item | Finding | Status |
|---|---|---|
| Names | "A11 Standard" and "A11 Prime" (model code A11P on a reseller listing). Share one command manual, A11-Prime/Standard-E Rev001. | CONFIRMED-SNIPPET (1, 2, 5) |
| Resolution | 180 dpi (7 dots/mm) | CONFIRMED-SNIPPET for the A11 line (3) |
| Speed, method | Direct thermal, 250 mm/s | CONFIRMED-SNIPPET (3) |
| Paper | Product page text: "2 inch or 3 inch" direct thermal printer with auto cutter. A "2 inch partition" is in the Prime box. So 58 mm and 80 mm paper are both supported. | CONFIRMED-SNIPPET (4, 1) |
| Print width in dots | UNCONFIRMED. INFERENCE only: 180 dpi on an 80 mm roll is normally about 72 mm printable, which is 512 dots. Do not hardcode this. | UNCONFIRMED |
| Characters per line, Font A and B | UNCONFIRMED | UNCONFIRMED |
| Cutter | "Auto cutter" is stated. Partial or full is UNCONFIRMED. | PARTIAL |

## Q2. Command set

| Item | Finding | Status |
|---|---|---|
| ESC/POS compatibility | UNCONFIRMED. A snippet of the command manual shows a DLE EOT entry with n = 1 to 4, in alphanumeric command order. | UNCONFIRMED (6) |
| Star emulation | UNCONFIRMED. An older sibling (A10) manual reportedly selects Epson or Star drawer compatibility by DIP switch. That is about the drawer, not full emulation. | UNCONFIRMED (7) |
| ESC @, bold, GS !, alignment, GS V, code pages, buzzer | UNCONFIRMED for the A11 Prime. | UNCONFIRMED |
| ESC p m t1 t2 (drawer pin, pulse times) | UNCONFIRMED | UNCONFIRMED |
| DLE EOT n | Listed, n = 1 to 4 | CONFIRMED-SNIPPET (6) |
| GS a, GS r | UNCONFIRMED | UNCONFIRMED |

## Q3. Interfaces and Ethernet

| Item | Finding | Status |
|---|---|---|
| Ports | Prime box contents: serial cable, USB A-B cable, AC/DC adapter. User manual has an Ethernet interface pin table. So USB-B, serial and Ethernet are likely. One drawer port is listed on the A11 page. | CONFIRMED-SNIPPET (1, 3) |
| Drawer connector type (RJ11 or RJ12) | UNCONFIRMED | UNCONFIRMED |
| Default IP / DHCP | UNCONFIRMED for the A11 Prime. A8 Prime sibling: 192.168.10.10 / 255.255.255.0 / port 9100, check via self-test. | UNCONFIRMED (8 is a different model) |
| Raw TCP port | 9100 is stated only for the A8 Prime. A11 Prime UNCONFIRMED. | UNCONFIRMED |
| Self-test | The Prime manual has a Self Test section. The button procedure and whether it prints the network page are UNCONFIRMED. | UNCONFIRMED |
| Static IP utility | UNCONFIRMED (utility name, web page, or DIP switch not found). | UNCONFIRMED |

## Q4. USB on Windows

- All UNCONFIRMED: driver name, virtual COM port or USB printer class, and whether the RAW datatype works.
- The Prime ships with a driver CD. That suggests a Windows driver exists (CONFIRMED-SNIPPET, 1). Its name is not known.
- INFERENCE, not a source: most ESC/POS printers with a vendor driver accept RAW jobs through the spooler. Test this on the shop hub before relying on it.

## Q5. Cash drawer

| Item | Finding | Status |
|---|---|---|
| Drawer ports | One drawer port on the A11 | CONFIRMED-SNIPPET (3) |
| Adapter | 24 V, 2.5 A power adapter. This is the printer's supply, not necessarily the drawer line voltage. | CONFIRMED-SNIPPET (3) |
| Drawer voltage, pin, kick over USB vs Ethernet | UNCONFIRMED | UNCONFIRMED |
| INFERENCE | The kick is a command in the data stream, so it should work on any interface that carries print data. Not documented in anything I saw. | INFERENCE |

## Q6. Paper-out and cover-open status

- UNCONFIRMED for the A11 Prime. DLE EOT n=1 to 4 exists (6), but the bit meanings for this model were not seen.
- INFERENCE, not a source: status can usually be read back over Ethernet raw TCP or a COM port. Through the Windows spooler on USB it generally cannot.

## Q7. Command families in common use (general knowledge, not POSBANK specific; no source fetched)

- Epson ESC/POS: the de facto standard; most thermal printers copy it.
- ESC/POS clones (Bixolon, Citizen, Sewoo, many Chinese OEMs): mostly compatible, but code pages, status bits and barcodes vary. Bixolon publishes its own command manual (9).
- Star Line Mode: Star's older command set, used by TSP100 and similar in line-mode.
- StarPRNT: Star's newer set that adds graphics and status features.
- Star Graphic / raster mode: Star's bitmap printing mode on TSP100 GraphicOnly models; text commands do not work.
- Star ESC/POS emulation: some Star models can emulate Epson through a setting.
- Others: Zebra ZPL and CPCL are label and mobile families, not receipt-focused.

## Open uncertainties

1. Everything marked UNCONFIRMED above. The two POSBANK manuals are the fix.
2. Whether the A11 Prime has a command-set DIP switch (Epson vs Star mode), as an older sibling's manual suggests.
3. Windows driver behaviour on the owner's actual hub, which needs a bench test.

## What could stop USB printing or the drawer

- Nothing confirmed. Risks to check on the bench:
  - No known Windows driver name, so the queue name must be read from the hub.
  - If the printer is set to Star mode by DIP switch, ESC/POS bytes may print as garbage.
  - If the drawer kick needs the other pin or a different pulse time, ESC p may not fire.
  - Status read-back over USB through the spooler is not expected to work.

## Sources

1. POSBank A11 Prime User manual (A11-Prime-E Rev002), via search summary only: https://manuals.online/posbank/printer/a11-prime/user-manual/1ltnc
2. POSBank A11 Standard, A11 Prime Command Manual: https://manualmachine.com/posbank/a11standard/20598686-command-manual
3. POSBANK A11 official page (Korean site): https://posbank.com/kor/hardware/a11-pos-printer.php
4. POSBANK A11 official page (US translation): https://posbank.com/trans_hardware/a11-pos-printer.php?trans=usa
5. eBay.de resale listing, A11 Prime A11P: https://www.ebay.de/itm/205570682137
6. A11 Prime command manual, second copy: https://manualmachine.com/posbank/a11prime/22445195-command-manual
7. POSBank A10 User Manual: https://www.manualslib.com/manual/831499/Posbank-A10.html
8. POSBank A8 Prime User manual (sibling model): https://manuals.online/posbank/printer/a8-prime/user-manual/1max8
9. Bixolon command manual (general reference): https://www.bixolon.com/_upload/manual/Manual_Command_Thermal_POS_Printer_ENG_V1.01[0].pdf
