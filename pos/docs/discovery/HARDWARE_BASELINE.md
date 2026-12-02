# Hardware baseline: the screens and printers in the PrISM quote (research, 2026-11-24)

> **What the lead takes from this (2026-11-24).** The owner sent a Microworks PrISM quote as the
> baseline for hardware: five Touch Dynamic Pulse Ultra all-in-ones and a Dell with a 15-inch
> touchscreen, two Epson TM-U220 (impact) and two TM-T88V (thermal) printers, two drawers.
> **Screens are checked at 1024 by 768, full screen, at 100% scaling.** The TM-T88V prints 42
> characters a line, the same as the shop's POSBANK A11, so its tickets need no change. The
> TM-U220 is a different kind of printer (impact, 33 to 42 characters, inverted text not
> confirmed, slow): the kitchen ticket's inverted NO lines must be tried on one before a
> TM-U220 is trusted in the kitchen (risk R-108).


Date of research: 2026-11-24. Tier 2 lookup. Web requests used product names only.


Status key: CONFIRMED = read on the maker's page or data sheet. REPORTED = a reseller, review, third-party manual or search snippet says so. NOT FOUND = not located.

Access limits: Epson's own PDFs and ESC/POS reference pages returned 403 or unreadable binary to the fetch tool. Touch Dynamic's product page returned 429 (rate limit). Figures marked REPORTED come from search-result text or secondary copies, not from a page read in full. Re-check the marked items before ordering.

## Direct answer

1. Screens: the 15-inch class is 4:3 at 1024 x 768. At Windows default 100% scale that is a 1024 x 768 CSS-pixel browser. At 125% it is about 819 x 614 CSS pixels. Touch Dynamic's Pulse Ultra 15" is 1024 x 768 (REPORTED). The Elo 1523L 15" is 1024 x 768 PCAP (REPORTED). No Dell 15" touch monitor was found (NOT FOUND).
2. Printers: the TM-T88V on 80 mm paper gives 42 characters (Font A, 12 x 24) or 56 (Font B, 9 x 17) (CONFIRMED, Epson AU spec page). The TM-U220B on 76 mm paper gives about 40 to 42 columns in one font and 33 to 35 in the other, and the page does not say which font is which (CONFIRMED figures, mapping NOT FOUND).
3. Inverted (white on black) text on the TM-U220: NOT CONFIRMED. Epson's TM-U220B page does not list it, and I could not open the command reference to check. Treat it as unknown until tested on the unit.
4. The TM-U220 is a 9-pin impact printer at roughly 4.7 lines per second at 40 columns. The TM-T88V is up to 300 mm/s. Design the kitchen print path for that difference.
5. Cash drawers: pin 2 and pin 5 are the standard drive pins for ESC p (REPORTED). Pin 4 carries 24 V (REPORTED). The exact ESC p bytes and timings were not verified from Epson's reference (NOT FOUND at primary source).

## What to size for

### Screens

| Screen | Size | Native pixels | Aspect | Default Windows scale (see C) | Browser CSS px full screen at 100% | at 125% | at 150% | Source status |
|---|---|---|---|---|---|---|---|---|
| Touch Dynamic Pulse Ultra 15" (model in quote unclear) | 15" | 1024 x 768 | 4:3 | 100% likely (inference) | 1024 x 768 | 819 x 614 | 683 x 512 | REPORTED (2022 spec sheet via search; product page text) |
| Touch Dynamic Pulse Ultra 17" (comparison, not in quote) | 17" | 1280 x 1024 | 5:4 | 100% likely (inference) | 1280 x 1024 | 1024 x 819 | 853 x 683 | REPORTED |
| Elo 1523L PCAP POS monitor (example of a typical 15") | 15" | 1024 x 768 | 4:3 | 100% likely (inference) | 1024 x 768 | 819 x 614 | 683 x 512 | REPORTED (Elo listing text via search) |
| 15.6" widescreen (example only) | 15.6" | 1366 x 768 | ~16:9 | 100% or 125% (not verified) | 1366 x 768 | 1093 x 614 | 911 x 512 | NOT FOUND as a spec for this quote |
| 1080p panel (example only) | 21-24" | 1920 x 1080 | 16:9 | 125% on some (REPORTED, community) | 1920 x 1080 | 1536 x 864 | 1280 x 720 | REPORTED / community |

Scale math is physical pixels divided by the scale factor. The 125% and 150% figures are that division, rounded (inference from Microsoft's scaling model, see Section C).

### Printers

| Item | Epson TM-U220B (impact, kitchen) | Epson TM-T88V (thermal, counter) |
|---|---|---|
| Paper width | 57.5, 69.5 or 76 mm rolls, 83 mm max roll diameter (CONFIRMED, Epson AU page) | 79.5 mm (80 mm) or 57.5 mm (58 mm) rolls, 83 mm diameter (CONFIRMED, Epson AU page) |
| Characters per line | 40 or 42 and 33 or 35 columns at 76 mm; mapping to font not stated on the page (CONFIRMED figures, mapping NOT FOUND) | Font A (12 x 24): 42. Font B (9 x 17): 56. At 80 mm (CONFIRMED) |
| Dots per line / resolution | NOT FOUND | About 512 dots, 180 dpi (REPORTED, Epson manual via third-party copy) |
| Inverted (white on black) | NOT CONFIRMED | Not checked on Epson page (NOT FOUND) |
| Double width / height | Listed as supported for the model (REPORTED, search summary of Epson's model table). Not verified | NOT FOUND on the spec page; standard ESC/POS commands (inference) |
| Bold / emphasised | Emphasised mode command listed in the TM-U220 command list (REPORTED) | NOT FOUND on spec page |
| Graphics (bit image) | NOT FOUND | Not verified on the spec page; standard ESC/POS (inference) |
| Colour | Black or black/red ERC-38 ribbon (CONFIRMED, Epson AU page). Red as second colour via ESC r: REPORTED command, support NOT CONFIRMED | Monochrome (inference from model family) |
| Cut | Auto cutter, full or partial (REPORTED, Epson-published price list via search). Epson AU page does not state | Auto cutter; full or partial not stated on spec page (NOT FOUND). Autocutter life 2 million cuts on specified paper (CONFIRMED) |
| Cash drawer port | DK connector (REPORTED, TM-U220 manual via search) | DK port; pin 2 or pin 5 drive, pin 3 status, pin 4 24 V (REPORTED, Epson manual via search, see F) |
| Print speed | About 4.7 lines/s at 40 columns; about 6 lines/s at 30 columns (CONFIRMED, Epson AU page) | Max 300 mm/s (CONFIRMED, Epson AU page) |
| Interfaces | RS-232C, bidirectional parallel; USB and 10Base-T (Ethernet) are dealer options or per-model (CONFIRMED, Epson AU page) | RS-232, bidirectional parallel, USB, USB with power, Ethernet 10/100, Wi-Fi 802.11b (CONFIRMED, Epson AU page) |
| Default raw network port | NOT FOUND | NOT FOUND |
| DLE EOT status | Listed as supported in TM-U220 command list (REPORTED, search snippet). Not verified | NOT FOUND (standard in ESC/POS family; not verified for this unit) |

## Answers A to G

### A. Touch Dynamic Pulse Ultra (all-in-one station)

- Screen sizes: 15" and 17". (REPORTED: product text and 2022 spec sheet via search; https://www.touchdynamic.com/wp-content/uploads/2022/02/Pulse-Ultra-AIO-2-17-22.pdf and product page https://touchdynamic.com/products/pulse-ultra-all-in-one)
- Native resolution: 15" = 1024 x 768 (4:3); 17" = 1280 x 1024 (5:4). (REPORTED, same 2022 spec sheet. A 2024 spec sheet at https://www.touchdynamic.com/wp-content/uploads/2024/03/TD_Pulse-Ultra_Spec.pdf redirects to a Shopify file that did not render; NOT RE-CHECKED.)
- Touch technology: projected capacitive, LED backlight, 350 nits. (REPORTED, 2022 spec sheet.)
- Processor options (15"): Intel Celeron J6412 and Core i3-1115G4 on the product page; a listing also shows Core i5-11135G7 (REPORTED).
- RAM: 8 GB DDR4 default, expandable to 32 GB (REPORTED, product page text).
- Storage: 128 GB NVMe default (REPORTED).
- Operating systems: Android, Windows (default Windows 11 IoT LTSC), Linux (REPORTED).
- Ports (serial, USB, Ethernet, cash drawer, customer display): NOT FOUND. Product and spec pages were rate-limited or unreadable.
- Rear customer display or card reader mount: NOT FOUND.
- Base configuration: NOT FOUND as a stated base. The default listed is 8 GB RAM, 128 GB NVMe, Windows 11 IoT LTSC (REPORTED), which may not match the quote.
- Lifecycle: a Barcodes Inc listing says discontinued (REPORTED, https://www.barcodesinc.com/touch-dynamic/pulse-ultra-all-in-one.htm/page=5/). Touch Dynamic's own pages still show it. Ask the vendor.

### B. Typical 15-inch POS touchscreen sold with a Dell OptiPlex Micro

- No Dell-branded 15" touchscreen monitor was found (NOT FOUND). Dell's OptiPlex Micro bundles seen in search were 24" (1920 x 1200) and an all-in-one 23.8" (1920 x 1080). Those are not 15".
- Common 15" POS panels found: Elo 1523L and 1517L (PCAP) at 1024 x 768, 4:3 (REPORTED, Elo listing and retailer text). The Elo 1515L is discontinued.
- 1024 x 768 at 4:3 is still the norm at 15" for POS touch panels in the search results (REPORTED). A 15.6" 1366 x 768 panel is a different class and was not found in this quote.

### C. Windows display scaling

- Microsoft's scale plateaus are 100, 125, 150, 175, 200 and so on (CONFIRMED, Microsoft Learn, https://learn.microsoft.com/en-us/windows/apps/design/layout/screen-sizes-and-breakpoints-for-responsive-design, updated 2026-07).
- Microsoft's breakpoint table gives 1024 x 640, 1366 x 768 and 1920 x 1080 as example PC window sizes. That is a layout guide, not a default (CONFIRMED, same page).
- Microsoft does not state a default scale per resolution or size in the pages read (NOT FOUND as an official default).
- Community reports say Windows recommends 125% on some 1080p displays and 100% on others. The recommendation depends on panel size and resolution (REPORTED, Microsoft Q&A and HP forum, not authoritative).
- Inference: a 15" 1024 x 768 panel is about 86 px per inch, so Windows would normally recommend 100%. Treat 100% as the expected default, not a fact. Confirm on the delivered unit.
- CSS px for a full-screen (kiosk) browser = native pixels divided by scale. See the screen table above.

### D. Epson TM-U220 (Ethernet, auto cutter, the TM-U220B)

- Paper: 57.5, 69.5 or 76 mm rolls; 83 mm maximum diameter (CONFIRMED, Epson AU page https://www.epson.com.au/products/receipt-printers/kitchen-printers/TM-U220B).
- Characters per line at 76 mm: 40 or 42 columns and 33 or 35 columns, with character cells 1.2 x 3.1 mm and 1.6 x 3.1 mm (CONFIRMED figures). Which figure is 7x9 and which is 9x9 is not stated. A third-party table gives 16 cpi and 13.3 cpi for the two fonts, and 17.8/14.5 cpi elsewhere. These conflict (REPORTED, several sources). Measure on the printer.
- Inverted text: NOT CONFIRMED.
- Double width and height: REPORTED (model table snippet lists ESC ! as supported). Not verified.
- Bold / emphasised: REPORTED (ESC E listed for the model). Not verified.
- Red: the ribbon is ERC-38, black or black/red (CONFIRMED). The second-colour command is ESC r in the standard ESC/POS set (REPORTED). Support on the U220 NOT CONFIRMED.
- Bit-image graphics: NOT FOUND.
- Command set: ESC/POS, with a model-specific supported list. Epson's reference says the TM-U220 has partial compatibility with TM-U300 commands (REPORTED). Unsupported commands: NOT FOUND (the model table page was blocked).
- Cut type: auto cutter, full or partial (REPORTED, Epson-published price list via search). Epson's TM-U220B page does not state.
- Print speed: about 4.7 lines/s at 40 columns, 16 cpi; 6 lines/s at 30 columns (CONFIRMED, Epson AU page).
- Cash drawer port: DK connector (REPORTED, TM-U220 manual via search). Pin list from the TM-U220A manual: 1 frame ground, 2 drive 1, 3 open/close status, 4 +24 V, 5 drive 2, 6 signal ground (REPORTED; the U220A, not the B, so confirm).
- Default raw network port: NOT FOUND.
- DLE EOT status: REPORTED as in the TM-U220 command list. Not verified.
- Dimensions: about 160 W x 248 D x 133 H mm (REPORTED, European distributor).
- Ethernet model SKU: Epson AU lists TM-U220B Ethernet as C31C514778. A US retailer lists C31C514667. The two conflict. Confirm before ordering (REPORTED).

### E. Epson TM-T88V

- Paper: 79.5 mm (80 mm) or 57.5 mm (58 mm) rolls, 83 mm diameter (CONFIRMED, Epson AU page https://www.epson.com.au/pos/products/printers/DisplaySpecs.asp?id=tmt88v).
- Characters per line: Font A (12 x 24) 42 columns; Font B (9 x 17) 56 columns, at 80 mm (CONFIRMED, Epson AU; matches the Epson TM-T88V manual figures in search).
- Dots per line and resolution: about 512 dots and 180 dpi, printable width 72 mm (REPORTED, Epson TM-T88V manual via third-party copy).
- Inverted, double size, bold: not found on the spec page. Standard ESC/POS, not verified for this model (NOT FOUND as a confirmed fact).
- Cut type: auto cutter, full or partial not stated (NOT FOUND). Autocutter life 2 million cuts with specified paper (CONFIRMED).
- Cash drawer: pulse on pin 2 or pin 5 (REPORTED, TM-T88V reference via search). A built-in-buzzer model is meant for pin 2. Pin 5 needs a printer setting change (REPORTED). Pin 4 = 24 V, pin 3 = status (REPORTED, though the 24 V note came from the TM-T88IV manual).
- Default raw network port: NOT FOUND.
- DLE EOT status: NOT FOUND for this model.
- Difference from TM-T88VI/VII that matters for drivers: NOT FOUND in a primary source. Search surfaced a POSGuys FAQ saying a TM-T88VI drawer did not open and suggesting pin testing (REPORTED, one retailer FAQ). Epson has separate pages for the TM-T88VI and VII (not read). Check the VI/VII technical reference before choosing a driver profile.

### F. Cash drawers through an Epson printer

- ESC p is the standard drawer pulse command. Syntax per Epson's reference: ESC p m t1 t2 (REPORTED, via search summary; Epson reference page returned 403).
- Pin selection: m = 0 selects pin 2, m = 1 selects pin 5 (REPORTED, several manuals).
- Timing: t1 and t2 are in 2 ms units. ON = t1 x 2 ms, OFF = t2 x 2 ms (REPORTED). Epson's TM-T80 manual limits the duty (ON / (ON + OFF)) to 0.2 or less (REPORTED, via search).
- Usual pulse used in POS software: ESC p 0 25 250 (about 50 ms on, 500 ms off). This is common practice, not verified from a fetched source (inference).
- Drawer power: pin 4 is 24 V on Epson drawer connectors (REPORTED). Check the drawer's rated voltage and load before connecting; drawer maker specs vary (REPORTED).

### G. What would surprise a team used to an 80 mm thermal printer at 42 characters and a 1024 x 768 browser

1. The kitchen impact printer is not a thermal printer. It is a 9-pin dot-matrix with ribbon, much slower (about 4.7 lines/s at 40 columns). It needs ribbon changes and makes noise. The ticket layout and print-time budget will differ (CONFIRMED speed; REPORTED ribbon life: black 3 x 106 characters, B/R 15 x 105 black and 75 x 104 red).
2. The TM-U220 column count is about 40 to 42 at 76 mm, not 42 at 80 mm. The TM-T88V Font B gives 56 columns, so two printers in the same shop need two layouts or a fixed font per printer (CONFIRMED).
3. The 15" touch panel is 4:3. A layout tested at 1024 x 768 at 100% is fine. At 125% Windows gives about 819 x 614 CSS px, which is a much smaller working area. Default scale on the delivered unit must be checked (inference plus REPORTED).
4. The 15" monitor on the quote is unnamed. Pulse Ultra is 4:3 and may be discontinued. Ask the vendor for the exact model and panel.
5. Two different SKUs for the TM-U220B Ethernet model are in circulation (REPORTED). Order by the vendor's stated SKU and confirm the interface.
6. Drawers on impact printers and thermal printers use the same DK pins, but the 24 V on pin 4 must match the drawer (REPORTED).
7. Epson's spec figures for the TM-U220B print speed and columns do not reconcile cleanly with the cpi figures. Test on the printer.

## Open uncertainties

- Touch Dynamic: which model the quote means, its current (2024/2026) spec, all ports, cash-drawer port, customer display and card reader mount. Product page was rate-limited. The 2024 spec PDF did not render.
- Dell: no Dell 15" touch monitor found. The quote's monitor is unidentified.
- Windows default scale on the delivered unit: not an official Microsoft default. Test.
- TM-U220: which columns map to which font; inverted text; bit-image; unsupported command list; DLE EOT; default raw network port; cut type. Epson's PDFs and reference pages were blocked. Read the TM-U220 technical reference (https://files.support.epson.com/pdf/pos/bulk/tm-u220_trg_en_std_revh.pdf) directly.
- TM-T88V: dots per line and dpi (REPORTED only), default raw network port, DLE EOT, inverted and double size, cut type. Read the TM-T88V technical reference (https://files.support.epson.com/pdf/pos/bulk/tmt88v_trg_reve.pdf) directly.
- TM-T88V vs VI/VII driver differences: not found in a primary source.
- ESC p exact bytes and timings: verify against Epson's ESC/POS reference for the specific model.
- Dates: Touch Dynamic 2022 and 2024 sheets; Epson AU pages undated; Microsoft pages updated 2026. Anything older than the purchase date should be checked again.

## Next steps for the lead

1. Ask the vendor for the exact Touch Dynamic model, its 15" panel model, and the default Windows scale on the delivered unit.
2. Download the two Epson technical reference PDFs above and check the marked items (TM-U220 and TM-T88V). Then update this brief.
3. Print a test ticket on the TM-U220 at 76 mm and count columns in each font; test inverted and double-size text on that same unit.

## Sources

Primary (maker or standards body):
- Epson Australia, TM-U220B product page (undated, read 2026-11-24): https://www.epson.com.au/products/receipt-printers/kitchen-printers/TM-U220B
- Epson Australia, TM-T88V spec page (undated, read 2026-11-24): https://www.epson.com.au/pos/products/printers/DisplaySpecs.asp?id=tmt88v
- Epson support, TM-U220 product page (blocked to fetch, links only): https://epson.com/Support/Point-of-Sale/Impact-Printers-%28Dot-Matrix%29/Epson-TM-U220/s/SPT_C31C514103
- Epson TM-U220 technical reference guide, Rev H (blocked to fetch): https://files.support.epson.com/pdf/pos/bulk/tm-u220_trg_en_std_revh.pdf
- Epson TM-T88V technical reference guide, Rev E (binary, not readable): https://files.support.epson.com/pdf/pos/bulk/tmt88v_trg_reve.pdf
- Epson ESC/POS command reference (403 to fetch; search snippets only): https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/esc_lp.html and https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/tmu220.html
- Microsoft Learn, screen sizes and breakpoints (updated 2026-07-14): https://learn.microsoft.com/en-us/windows/apps/design/layout/screen-sizes-and-breakpoints-for-responsive-design
- Microsoft Learn, high-DPI desktop development (updated 2026-09-10): https://learn.microsoft.com/en-us/windows/win32/hidpi/high-dpi-desktop-application-development-on-windows
- Microsoft Support, make text and apps bigger: https://support.microsoft.com/en-us/topic/c3095a80-6edd-4779-9282-623c4d721d64

Vendor, reseller or third-party manual (REPORTED):
- Touch Dynamic, Pulse Ultra AIO spec sheet, 2 Feb 2022: https://www.touchdynamic.com/wp-content/uploads/2022/02/Pulse-Ultra-AIO-2-17-22.pdf
- Touch Dynamic, Pulse Ultra AIO product page (rate-limited; from search text): https://touchdynamic.com/products/pulse-ultra-all-in-one
- Touch Dynamic, Pulse Ultra spec 2024 (redirect target did not render): https://www.touchdynamic.com/wp-content/uploads/2024/03/TD_Pulse-Ultra_Spec.pdf
- Barcodes Inc, Pulse Ultra listing (discontinued note): https://www.barcodesinc.com/touch-dynamic/pulse-ultra-all-in-one.htm/page=5/
- Elo Touch, 1523L 15" touchscreen monitor (from search text): https://www.elotouch.com/1523l.html
- Epson TM-U220 manual extracts via ManualsLib (DK port and drawer pinout): https://www.manualslib.com/manual/969296/Epson-Tm-U220.html?page=72
- Epson TM-T88V manual extracts via ManualsLib (drawer pins): https://www.manualslib.com/manual/1216163/Epson-Tm-T88v.html?page=76
- ESC p parameter summary via search (NCR manual page, cross-checked with other vendors): https://www.manualslib.com/manual/774980/Ncr-7158.html?page=160
- CDW, TM-U220B quick specs: https://www.cdw.com/product/Epson-TM-U220B/1008513
- POSGuys FAQ on TM-T88VI drawer (retailer): https://posguys.com/Faq/Details/2188/My-cash-drawer-will-not-open-with-my-TM-T88VI-What-could-be-causing-this
- European distributor datasheet for TM-U220B (search snippet, not opened): https://www.scansource.com/~/media/pos-and-barcode-us/brands/epson/training/pdf2/Epson-TM-U220B-Datasheet-EN
- Stanford IT, OptiPlex Micro bundle reference (search snippet): https://uit.stanford.edu/hardware/dell-optiplex-7070-micro
