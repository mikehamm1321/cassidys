# ADR-0006: Printer profile abstraction (ESC/POS and Star modes) over a ticket document model

- **Status:** Accepted (printer models pending Q-08)
- **Date:** 2026-11-06
- **Related tasks:** M0-T05, M4-T02, M4-T03, M4-T04

## Context
Cassidy's has Star TSP100-series printers. Some TSP100 variants accept only Star Graphic (raster) data; others accept Star Line Mode or ESC/POS emulation, sometimes only through the Windows driver. Future printers may be Epson ESC/POS. Kitchen tickets have strict layout rules (halves, removals, MODIFIED banners) that must not depend on the printer brand.

## Decision
`packages/printing` renders a **ticket document model** (lines, alignment, emphasis, inverted text, cut, drawer kick) from an order, then an **encoder per printer profile** turns it into bytes: `escpos`, `star-line`/`starprnt`, `star-graphic` (render to a 1-bit bitmap at printer width and send raster commands), and a `windows-spooler` RAW fallback for USB-only printers. `services/hardware` owns delivery (TCP 9100 or the Windows print queue), retries and status. Profiles are chosen per printer in config.

## Alternatives considered
- **ESC/POS only:** fails on raster-only Star models. Rejected.
- **Browser printing / HTML through the printer driver:** unreliable formatting, popups, no durable queue. Rejected (see the `escpos-printer` skill).
- **A third-party print server (QZ Tray, PrintNode):** adds a dependency or subscription and still needs our layout logic. Not needed.

## Consequences
- Good: layout is tested once as text snapshots; adding a printer model means adding an encoder, not touching tickets.
- Bad: raster encoding needs a bitmap font renderer and is slower; exact Star command bytes must come from Star's manuals for the confirmed models (M0-T05 before M4-T05).
