# @cassidys/printing

Ticket document model and encoders per printer profile (pure)

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Kitchen documents (M4-T02)

`kitchenTicket(order, options)` builds a versioned semantic document; encoders consume
the same lines/styles. Input is a minimal view of the hub's kitchen snapshots and
complimentary quantities, never a second pricing engine. The caller supplies routed
lines, station, column width, sent time, timezone and optional promised time.

Double-size headings wrap at half the printer's column count. Items are bold;
removals and every free-form note are bold/inverted so allergy visibility does not
depend on recognizing a word. Portion labels remain explicit. Hub modifier labels
already include NO/XTRA/etc and are preserved without duplicating those prefixes.

Pass `previous` for a MODIFIED ticket: unchanged lines disappear, changed lines show
REMOVE of the old instructions and ADD of the new ones. Removed notes and free items
are also explicit. Reprints require a reason and banner. Cancellation has its own banner.
M4-T06 is responsible for selecting the last kitchen-visible snapshot and station.

The ASCII baseline transliterates accents, quotes and fractions, strips control bytes,
and replaces unsupported glyphs with `?`. No input can emit a printer command. Width
is configurable (16–96 columns); every wrapped line respects its scale. Documents end
with four feed lines and a partial cut, without a drawer action.

Fifteen reviewed text snapshots cover the main layouts, with additional assertions for
styles, boundaries, notes/complimentary changes, input immutability and no prices.
These are document tests, not a claim of physical printer validation (Q-08/M4-T05).
