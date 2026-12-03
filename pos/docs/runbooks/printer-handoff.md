# Handoff: inspect and test the receipt printer on the owner's PC

Written 2026-11-24 by the cloud session, for a Claude Code session running on the owner's
Windows PC (in `C:\Dev\cassidys-pos`, on `integration/2026-11`). The owner is not an
engineer: report in plain language.

## State

- Branch `integration/2026-11` (pull request 1 into `main`, not merged). Never merge to
  `main`, tag, deploy, or change real prices, tax or fees. No new dependencies.
- Commits: one per task through `node scripts/ship.mjs --message <file>` (runs the full
  check). Push to `integration/2026-11` only. Never commit `.env` or `.env.stripe-sandbox`.
- A local-only branch `fix/dev-db-loopback-only` (commit 4c0d832, off `main`) keeps the dev
  database reachable from this PC only. It is not in this branch yet: while testing, the
  practice database is reachable from other devices on the home network. Tell the owner;
  do not merge it here without asking.
- Read first: `AGENTS.md`, the top of `docs/PROGRESS.md` and its 2026-11-23 entries,
  `docs/runbooks/printer-bench-test.md`, `docs/discovery/POSBANK_A11_PRINTER.md`,
  `docs/discovery/STAR_COMMANDS.md`.

## The printer

- POSBANK A11 Prime, on USB (it has an Ethernet port too). The owner says it has printed
  tickets from this PC before, so a driver and a Windows queue are probably installed.
- Known (POSBANK's product page): 180 dpi, 74 mm print width, 42 characters a line (Font A).
  The POS defaults to 48, so its entry needs `"columns": 42, "widthDots": 504`.
- Not known: whether it takes ESC/POS as-is, its cut command, the drawer pin and pulse, what
  status it reports over USB, its code pages. Its manuals are behind POSBANK's member login,
  so they may exist only on this PC (driver folder) or the driver CD.
- Per-printer settings already exist (hub-install runbook, "printers"): `drawer` (pin and
  pulse, escpos only), `cut`, `feedLines`, `statusCheck` (escpos on the network only).

## Do not

- Remove, rename or change the default of any printer queue, driver or port; update
  firmware or drivers; touch other point-of-sale software on this PC (the shop's old
  SelbySoft system may use this printer: print tests outside service hours).
- Move the printer to Ethernet or open a cash drawer without asking the owner first.

## Steps

1. **Inventory, read-only.** PowerShell: `Get-Printer | Format-List
   Name,DriverName,PortName,Shared,PrinterStatus`, `Get-PrinterDriver`, `Get-PrinterPort`.
   Note the A11's exact queue name, driver and port. Ask the owner to print its self-test
   page (usually: hold FEED while switching it on) and read you the firmware version,
   emulation, code page and interface settings.
2. **Find the manuals.** Search `C:\Program Files*`, `C:\POSBANK*`, Downloads and the driver
   CD for PDFs naming A11, PRIME or Command. Copy them to `docs/hardware/posbank-a11-prime/`
   with a README giving each file's source path, date and SHA256. Update
   `docs/discovery/POSBANK_A11_PRINTER.md` from the command manual: ESC/POS support, cut,
   drawer (ESC p pin and pulse), DLE EOT status bits, code pages, Font A columns.
3. **Practice hub.** `docs/runbooks/dev-setup.md`, then `Start-Cassidys-POS.cmd` (needs Docker
   Desktop). Install only what is missing, and tell the owner first.
4. **Load the printer.** Copy `packages/database/seed/home-one-printer.example.json` to
   `home-one-printer.json` (keep it out of commits). Set `queueName` to the exact Windows
   name; keep 42 and 504. `pnpm hub:setup printers --file home-one-printer.json`, then
   `pnpm --filter @cassidys/service-hardware start` and leave it running. Its first run builds
   the RawPrinter helper, never run on a real Windows PC before: capture any exact error.
5. **Bench test:** `docs/runbooks/printer-bench-test.md` steps 1 to 9 with the owner. Skip
   step 8 (drawer) unless the owner agrees to the network cable. For each step: worked, or
   exactly what happened; a photo of each page (readable or garbage, line width, cut). If the
   text is garbage, stop and check the emulation on the self-test page.
6. **Settings** from the manual or the test, in the printer's entry (`cut`, `feedLines`; on
   Ethernet `drawer`, `statusCheck`). Reload the file after each change.
7. **Known gap to watch:** with the printer switched off, Windows still takes the job and the
   POS marks it sent. Note when it prints after power returns, and whether it prints twice.

## Finish

- Write the results into `docs/runbooks/printer-bench-test.md` ("Results, <date>") and a short
  entry in `docs/PROGRESS.md`: what worked and what did not, the exact queue and driver
  names, the settings that worked, and any code change the results call for.
- A bug in our code: failing test first, then the fix (AGENTS.md). No speculative changes.
- Commit through `ship.mjs`, push, and tell the owner in plain words what works, what does
  not, and what is next.
