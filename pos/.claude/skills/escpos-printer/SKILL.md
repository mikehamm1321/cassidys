---
name: escpos-printer
description: >-
  Rules for printing kitchen tickets, customer receipts and opening the cash
  drawer on Cassidy's Pizza thermal printers using raw ESC/POS bytes over the
  LAN. Use whenever writing, changing or debugging anything that prints,
  formats a ticket or receipt, routes an order to a kitchen station, or kicks
  the cash drawer.
---

# ESC/POS printing for Cassidy's POS

Thermal printers do not render HTML. Every print job is a byte buffer of
ESC/POS commands sent from the **print service** (a small Node.js process on the
shop LAN) straight to the printer.

## Printer profiles (read first)

Cassidy's has **Star TSP100-series** printers (exact models pending, Q-08).
Some TSP100 models only accept **Star Graphic (raster)** data, and others take
ESC/POS only through the Windows driver. So:
- Build tickets as a **document model** (lines, styles, emphasis, cut) in
  `packages/printing`, then encode per printer profile: `escpos`,
  `star-line`/`starprnt`, `star-graphic` (render to a 1-bit bitmap, 576 dots
  wide for 80mm), or `windows-spooler` RAW fallback for USB-only printers.
- The layout and content rules below apply to **every** profile. The byte
  table applies to the `escpos` profile only. Look up Star command bytes in
  Star's own command manual for the confirmed model.
- See `docs/BLUEPRINT.md` §12.1 and ADR-0006.

## Hard rules

- **Never use `window.print()`**, browser print dialogs, or PDF rendering for
  tickets or receipts. The front end posts a print job to the print service;
  only the print service talks to printers.
- Network printers: send raw bytes over **TCP port 9100** to the printer's static LAN IP. Printer
  IPs and their roles (kitchen, expo, counter receipt) live in config, never
  hard-coded in components.
- Every job is **durably queued** before delivery. Retry only known pre-write
  failures. SENT records transport acceptance, not confirmed physical printing.
  A printer that's offline or out of paper must not lose the ticket. Raise a
  visible alert on the terminal after 2 failed attempts.
- Jobs are **idempotent in the database**: each logical ticket carries the key
  `orderId/stationId/revision`. A disconnect after possible delivery or an expired
  SENDING lease becomes UNKNOWN; never blindly resend it. Staff must reconcile
  uncertain output. An explicit reprint has its own ID, a reason and a REPRINT
  banner. Raw printer protocols cannot guarantee exactly-once physical paper.
- Format with a pure function `(order, station) => Uint8Array` so tickets can
  be unit-tested by snapshotting bytes or a decoded text preview.

## Paper layout (80mm)

- Font A = **48 columns** on Epson 80mm; some Star models are 42. Read column
  width from printer config; wrap and pad to it. Never let a line overflow.
- Money is right-aligned, formatted from **integer cents**, never floats.
- Strip or transliterate characters the printer code page can't print
  (curly quotes, emoji in customer names/notes).

## Kitchen ticket content (in this order)

1. Order type and number, double size: `DELIVERY #142`, `PICKUP #143`, `DINE-IN T4`.
2. Promised time and the time it was sent to the kitchen.
3. Each item, **bold**, quantity first: `2x LG PEPPERONI`.
4. Modifiers indented under their item. Group half-and-half pizzas clearly:
   `  LEFT: MUSHROOM`, `  RIGHT: ONION`, `  WHOLE: XTRA CHEESE`.
5. **Removals and allergies** are bold *and* inverted (white on black):
   `NO ONIONS`, `ALLERGY: NUTS`.
6. Order notes at the bottom, then feed and cut.

Kitchen tickets show no prices. Changes to a sent order print as a
`*** MODIFIED ***` ticket listing only what was added or removed.

## Command reference

| Purpose | Bytes |
| --- | --- |
| Initialize | `1B 40` |
| Bold on / off | `1B 45 01` / `1B 45 00` |
| Double width+height / normal | `1D 21 11` / `1D 21 00` |
| Inverted on / off | `1D 42 01` / `1D 42 00` |
| Align left / center / right | `1B 61 00` / `1B 61 01` / `1B 61 02` |
| Feed n lines | `1B 64 n` |
| Partial cut after feed | `1D 56 42 00` |
| Cash drawer kick (pin 2) | `1B 70 00 19 FA` |

Start every job with Initialize. End every job with a feed of 3–4 lines and a
cut. The drawer kick is its own job (`encodeDrawerKick`), never part of a ticket:
only for a payment recorded at that register or a "No Sale", each logged with
user and time in `drawer_opens`, sent within seconds or never (M6-T11).
Drawer kicks are TCP-only: Windows queues can retain a kick and open a drawer late.
Keep that guard in configuration and in the worker until M6-T11b proves timely queue
cancellation on the printer models named in Q-08. Drawer failures must not stop tickets.

## Testing

- Keep a `FakePrinter` that listens on a local port and saves received bytes,
  so tests and dev runs need no hardware.
- Snapshot-test the decoded text of: a half-and-half pizza, an item with a
  removal and an allergy, a modified order, and a 48-column overflow line.
