# @cassidys/printing

Ticket document model and encoders per printer profile (pure)

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Kitchen documents (M4-T02)

`kitchenTicket(order, options)` builds a versioned semantic document; encoders consume
the same lines/styles. Input is a minimal view of the hub's kitchen snapshots, never
a second pricing engine. Free items are not printed on a kitchen ticket (owner,
2026-11-24: on the driver's receipt only). The caller supplies routed
lines, station, column width, sent time, timezone and optional promised time.

Double-size headings wrap at half the printer's column count. Items are bold;
removals and every free-form note are bold/inverted so allergy visibility does not
depend on recognizing a word. Portion labels remain explicit. Hub modifier labels
already include NO/XTRA/etc and are preserved without duplicating those prefixes.

Pass `previous` for a MODIFIED ticket: unchanged lines disappear, changed lines show
REMOVE of the old instructions and ADD of the new ones. Removed notes are also
explicit. Reprints require a reason and banner. Cancellation has its own banner.
M4-T06 is responsible for selecting the last kitchen-visible snapshot and station.

The ASCII baseline transliterates accents, quotes and fractions, strips control bytes,
and replaces unsupported glyphs with `?`. No input can emit a printer command. Width
is configurable (16–96 columns); every wrapped line respects its scale. Documents end
with four feed lines and a partial cut, without a drawer action.

Fifteen reviewed text snapshots cover the main layouts, with additional assertions for
styles, boundaries, note changes, input immutability and no prices.
These are document tests, not a claim of physical printer validation (Q-08/M4-T05).

## Encoders (M4-T03)

`encodeTicket(document, { profile, widthDots })` emits ESC/POS, Star Line, StarPRNT,
or Star Graphic bytes. Text profiles reset style on every line; runtime validation
rejects control bytes, unsupported document versions and overflowing rows.
Windows RAW is a delivery transport, not a separate command language.

`rasterize(document, widthDots)` uses an original, source-controlled 5×7 ASCII font,
integer scaling, alignment, bold and inverse text. Its row-major bitmap is MSB-first,
one bit per dot. 576-dot output was visually inspected in `logs/m4-ticket-raster.png`.
Star Graphic sends uncompressed rows with explicit EOT mode and feed/cut behavior.
Raster height is bounded to 32,000 dots and width must be byte-aligned; no silent clipping.

Command references consulted 2026-11-07 (only this documented subset is implemented):

- [Epson ESC/POS reference](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/index.html): ESC @/M/R/a/E/d, GS B/!/V.
- [Star Line Rev 1.12](https://www.starmicronics.com/support/Mannualfolder/linemode_cm_en.pdf): initialization, Font A, emphasis, inversion, alignment, expansion, line feed and cutter.
- [StarPRNT Rev 2.25](https://www.starmicronics.com/support/Mannualfolder/StarPRNT_cm_en.pdf): the shared text command subset; model support tables still govern deployment.
- [Star Graphic Rev 2.32](https://www.starmicronics.com/support/Mannualfolder/star_graphic_cm_en.pdf): raster initialization/entry, continuous page, EOT mode, uncompressed auto-advance rows, EOT and exit.

Byte snapshots and explicit expected sequences cover every profile. These manual
versions support software development; exact printer/firmware compatibility and
paper/cutter behavior still require Q-08 inventory and M4-T05 bench checks. Never
infer that any TSP100 model accepts the text profiles. No ticket carries a drawer command
and no permanent printer settings are emitted.

## Cash drawer (M6-T11)

`encodeDrawerKick(profile)` is the whole job that opens a drawer on the printer's drawer
port: `1B 70 00 19 FA` (ESC p, pin 2, 50 ms on, 500 ms off) for `escpos`; `07` (BEL, "external
device 1 drive instruction") for the Star profiles. Star's support note "How to Open a Cash
Drawer from the Windows Command Prompt" gives that same single character (Ctrl+G) for the
TSP100, TSP100ECO, TSP100III and TSP650II. Not yet tried on a physical printer (Q-08).

## Customer receipts (M4-T07)

`receiptTicket(order, options)` consumes a submitted hub order snapshot. Item amounts,
discounts, fees, category tax and totals are displayed exactly as supplied, using
safe integer cents; the formatter never reprices or infers a balance. It prints
portion/modifier labels, order/table number, dated local order/promised
times, cancellation/reprint banners and the hub payment status. Amounts align to
the configured paper width and long labels wrap without dropping the amount.

Store name and footer are caller configuration. An opt-in blank tip line is layout
only. Option `payments` (from `receiptPayments(orderTenders)`, on the hub
`TenderStore.forReceipt`) adds a payments block: each standing Cash/Credit payment,
cash tendered and change as recorded, each refund as its own line, then Paid and
Balance due (only when the hub's `dueCents` is above zero). Undone payments are left
out. Paid and balance are what the pay sheet's `GET /orders/:id/tenders` says. Receipt
dispatch on payment is not built yet. No drawer command or payment action is emitted. Three text
snapshots cover 42/48 columns and cancellation/reprint; boundary and encoder checks
cover all four profiles. Physical printer verification still awaits Q-08.
