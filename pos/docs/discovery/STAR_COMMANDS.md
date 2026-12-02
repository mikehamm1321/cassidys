# Star printer commands vs. our encoders

Compared: `packages/printing/src/encoders.ts` (profiles `star-line`, `starprnt`, `star-graphic`) against
Star's StarPRNT Command Specifications. Page numbers are the printed page numbers in the PDF footer.
"txt:NNNN" is the line in the pdftotext extraction (a locator only).

## Short answer

- Every byte sequence our `star-line`/`starprnt` text path emits is a valid StarPRNT command with the meaning we
  intend. Two edge cases differ (feed count range, see table).
- The spec lists only one TSP100 generation: TSP100IV and TSP100IV SK. TSP100 (original), TSP100ECO and TSP100III
  are not named in the spec (so UNCONFIRMED for those).
- `ESC * r` (Star Graphic mode) does not appear anywhere in this spec. StarPRNT raster is `ESC GS S` / `ESC GS X`.
  So our `star-graphic` profile cannot be checked here, and a StarPRNT raster path would need new bytes.

## 1. Our text bytes vs the spec

| What we emit | Bytes (dec) | Verdict | What the spec says |
|---|---|---|---|
| Initialise | 27 64 | MATCH | `ESC @` "Command initialization" (p.103, txt:4968). Printer returns to memory-switch settings. |
| Intl. set USA | 27 82 0 | MATCH | `ESC R n`, "Specify international character set"; n=0 or 48 is USA (p.27, txt:1250). TSP100IV: Spec. 1 (n 0-14, 64, "0"-"9", "A"-"E"). |
| Font A | 27 30 70 0 | MATCH | `ESC RS F n`; n=0 Font-A 12x24, n=1 Font-B, n=2 Font-C on some models (p.22, txt:1082). TSP100IV: Spec. 1 (n 0-1). |
| Align | 27 29 97 n | MATCH | `ESC GS a n`; 0/48 left, 1/49 centre, 2/50 right (p.45, txt:2130). Supported on TSP100IV. |
| Bold on / off | 27 69 / 27 70 | MATCH | `ESC E` select emphasized, `ESC F` cancel (p.39; model table: OK on all). |
| Inverse on / off | 27 52 / 27 53 | MATCH | `ESC 4` select white/black inverted, `ESC 5` cancel (p.41, txt:1884). |
| Size 1x / 2x | 27 105 h w, h=w=0 or 1 | MATCH | `ESC i n1 n2`; n1 = height, n2 = width; 0 cancels, 1 = 2x (p.36, txt:1667). Range 0-5 (Spec. 1, TSP100IV) so 0/1 is safe. Order is height first, then width; we send equal values so order does not matter today. |
| Line feed | 10 | MATCH | `LF` "Feeds the currently specified amount of paper"; prints the line buffer (p.46, txt:2159). |
| Feed n lines | 27 97 n | DIFFERENT (edge) | `ESC a n` "Feed paper n lines", defined area 1 <= n <= 127 (p.46, txt:2174). Our validator allows 0-255. n=0 and n>127 are outside the defined area. Fix: clamp to 1-127, skip the command at 0 (and split 128-255 into two feeds). |
| Cut full | 27 100 2 | MATCH | `ESC d n`, n=2 (or 50): "Paper is fed to cutting position, then a full cut" (p.52, txt:2448). |
| Cut partial | 27 100 3 | MATCH | n=3 (or 51): "Paper is fed to cutting position, then a partial cut". |
| Drawer | 7 | MATCH (command) | `BEL` "External device 1 drive instruction" (p.140, txt:6642). Per-model table (txt:12676): TSP100IV OK; SM-L and SM-S/T: No. Not confirmed for older TSP100 models. |
| Trailer reset | 27 70 27 53 27 105 0 0 | MATCH | Same commands as above. |

No emitted sequence is NOT IN SPEC for `star-line`/`starprnt`. Note "star-line" here means the StarLine model
group in the spec (TSP650II, TSP700II, TSP800II, FVP10, TUP900, TUP500, txt:12202). That column shows `ESC RS F` as
"depends on the model" (the bullet mark) and `ESC GS S` the same way. Our code does not test for this, so a real
StarLine printer is UNCONFIRMED. (Inference: StarLine printers may also take the older Star Line Mode commands; this
spec does not describe them.)

## 2. Models

Spec cover: "Line Thermal Printer StarPRNT Command Specifications", Rev. 4.50, Star Micronics Co., Ltd.,
Special Products Division. No date is printed on the cover or first pages. The applicable-models list (p.11, txt:489-517):

| Family | Models named |
|---|---|
| mPOP | mPOP |
| SM-L / SM-S / SM-T | SM-L200, SM-L300, SM-S210i, SM-S220i, SM-S230i, SM-T300i, SM-T400i |
| mC-Print3 | MCP30, MCP31L, MCP31LB, MCP31C, MCP31CB (1st gen); MCP31CI, MCP31CBI (2nd gen) |
| mC-Print2 | MCP20, MCP21 |
| TSP100IV Series | TSP100IV, TSP100IV SK |
| Others | mC-Label3, mC-Label2, BSC10II, mC-Connect Drawer |

Quote: "Information contained herein applies to the following models ... TSP100IV Series: TSP100IV, TSP100IV SK".
The section 5 model table also has a "StarLine" column for TSP650II, TSP700II, TSP800II, FVP10, TUP900, TUP500.
TSP100 (original), TSP100ECO and TSP100III are not mentioned. There is no statement that TSP100-family printers
accept "raster only"; the spec marks TSP100IV as supporting text commands (ESC RS F, ESC GS t, ESC E, ESC GS a,
ESC a, ESC d, BEL, ESC GS S, ESC ACK SOH all "OK" or "Spec. 1"). Older TSP100 models: UNCONFIRMED here.

## 3. Cut (`ESC d n`, p.52)

| Goal | Bytes (dec) | Spec text |
|---|---|---|
| Full cut at current position, no feed | 27 100 0 (or "0" = 48) | "Full cut at the current position" |
| Partial cut at current position, no feed | 27 100 1 (or 49) | "Partial cut at the current position" |
| Feed to cutting position, then full cut | 27 100 2 (or 50) | "Paper is fed to cutting position, then a full cut" |
| Feed to cutting position, then partial cut | 27 100 3 (or 51) | "...then a partial cut" |
| Feed to tear bar | 27 100 116 | "Feed paper to the tear bar position" |

Defined area 0-3, 48-51, 116. Each form first prints any data in the line buffer. After a cut the printer treats it
as the top of the page. Our encoder only uses the two "with feed" forms, which is the safe choice.

## 4. Cash drawer (p.139-141)

| Command | Bytes (dec) | Meaning |
|---|---|---|
| `ESC BEL n1 n2` | 27 7 n1 n2 | Set external device 1 pulse width. 1 <= n1,n2 <= 127. Energizing time = 10 x n1 ms, delay = 10 x n2 ms. |
| `BEL` | 7 | External device 1 drive instruction. |
| `FS` | 28 | External device 1 drive instruction (same as BEL). |
| `SUB` | 26 | External device 2 drive instruction; fixed 200 ms on / 200 ms delay. |
| `EM` | 25 | External device 2 drive instruction; fixed 200 ms on / 200 ms delay. |

Default pulse (initial value): n1 = 20, n2 = 20, i.e. 200 ms energize, 200 ms delay. Devices 1 and 2 cannot fire at
once. Commands are buffered and run in order. Our `encodeDrawerKick` sends BEL alone, so it uses the printer's
stored pulse (default 200 ms): MATCH. Our escpos kick uses 50 ms; we do not need a Star pulse command unless the
drawer needs a different time. TSP100IV supports BEL and FS (txt:12676-12677).

## 5. Status

- `ESC ACK SOH` (27 6 1), "Real-time printer status (ASB status)" (p.106, txt:5139). Must not be used while ASB is
  enabled. ASB is turned on or off with `ESC RS a n` (27 30 97 n; p.~108, txt:5106; n=1 or 3 enables ASB, 255 sends it once).
- ENQ is not a status command in this spec (ENQ only appears as barcode text). That is an Epson-side idea.
- TSP100IV status is 15 bytes: Header-1 0x2F, Header-2 0x0C (version 6) (p.221-222).
- Printer status 1 (3rd byte, p.224): bit 5 Cover (0 closed, 1 open); bit 3 ONLINE/OFFLINE (1 = offline);
  bit 2 Drawer (1 = open; OK on TSP100IV); bit 6 "offline by switch input" is listed as not applicable on all
  models except the last column.
- Printer status 2 (4th byte, p.225): bit 5 non-recoverable error, bit 3 auto-cutter error, bit 6 head too hot,
  bit 1 head thermistor error.
- Printer status 4 (6th byte, p.226): bit 3 Paper end (1 = no paper); bit 2 near-end (inner) not on TSP100IV.
- Raw TCP 9100: p.20 (txt:1023-1026) says on Ethernet "sends the automatic status when the printer is connected to
  the print port (TCP#9100). The ASB and NSB status formats are the same." Section 4.2.2 (p.235) describes
  Ethernet status as ASB bytes, then a 2-byte Length, then optional status data. So status over 9100 is documented
  for Ethernet models. Whether our TSP100IV model is an Ethernet or a USB variant, and the exact wrapper bytes on
  9100, are UNCONFIRMED (read p.235-236 and test on hardware).

## 6. Code pages (`ESC GS t n`, p.23-24, txt:1106)

| Code page | n |
|---|---|
| CP437 (USA, Std. Europe) | 1 (also 3) |
| CP858 (Multilingual) | 4 |
| Windows-1252 (Latin-1) | 32 |
| Windows-1250 / 1251 | 33 / 34 |
| User blank page | 255 |
| 0 | "Normal" (printer's memory-switch default) |

TSP100IV: Spec. 1 (0-21, 32-34, 64-79, 96-98, 102, 255; Spec. 4 adds 110, 111 on some models). UTF-8 is available
as a mode, not as an n value: `ESC GS ) U pL pH fn m` with fn=48, pL=2, pH=0, m=1 (27 29 41 85 2 0 48 1) turns UTF-8
on (p.130, txt:6206-6239). Initial value is Invalid. The note says that when UTF-8 is on, `ESC GS t` has no effect
for SBCS settings. Our validator only allows printable ASCII (0x20-0x7E), so no code page is required today.

## 7. Raster vs `ESC * r`

- `ESC * r` does not appear in this spec (searched for "* r", "Star Graphic", "StarGraphic": no hits). It is the
  separate "Star Graphic Mode" command set, not documented here. Our whole `star-graphic` byte stream is therefore
  NOT IN SPEC: `ESC * r R`, `ESC * r A`, `ESC * r P 0`, `ESC * r E n`, the `b n1 n2` row, `ESC FF EOT`, `ESC * r B`.
  Source for those commands would be Star's separate Star Graphic Mode / StarPRNT Mode docs: UNCONFIRMED.
- StarPRNT raster: `ESC GS S m xL xH yL yH n d1...dk` (27 29 83 ...), "Print raster graphics data" (p.64, txt:3052).
  m=1, n=0 (black). Width in bytes xL + 256 xH from 1 to 128 (so up to 1024 dots, which covers 576). Height
  yL + 256 yH from 1 to 65535 (3200 on SM-L). Bit 7 is the leftmost dot; 1 = black. k = width bytes x height.
  Not usable in page mode. A compressed variant is `ESC GS X` (p.65). TSP100IV: OK.
- A StarPRNT raster ticket would be: 27 64, then `ESC GS S` (chunked into slices if the height is large),
  then `ESC a`/`ESC d 2|3`. No `ESC * r R/A/B` entry or exit is needed.

## Separate StarPRNT encoder: what must change

1. Today star-line and starprnt emit identical bytes, and all of them are valid StarPRNT. Keep as is.
2. Clamp `ESC a n` to 1-127 and omit it when feedLines is 0.
3. Add a code page selector only if non-ASCII text is allowed later (`ESC GS t 1` or 4 or 32).
4. If a raster profile is wanted for TSP100IV, build it on `ESC GS S`, not `ESC * r`.
5. Treat `star-graphic` as an unverified legacy path until its command source is found.
6. Add an optional drawer pulse (`ESC BEL n1 n2`) only if the bench shows the 200 ms default is wrong.

## Open uncertainties

- Spec has no date; only "Rev. 4.50". Check the download page for the release date.
- TSP100, TSP100ECO, TSP100III are not in this spec. Their command support is UNCONFIRMED.
- Exact ASB reply on TCP 9100 for the shop's model; the page numbers for ESC RS a and ESC ACK SOH are inferred.
- Bit meaning of "offline" combined with cover or paper end is as listed; error bits need bench tests.

## Sources

- Star Micronics, "Line Thermal Printer StarPRNT Command Specifications", Rev. 4.50 (no date on the cover),
  https://starmicronics.com/support/download/starprnt-command-specifications/ , read from the local PDF and its text
  extraction (starprnt.pdf / starprnt.txt in the session scratchpad).
- Our code: `packages/printing/src/encoders.ts`.
