# @cassidys/service-hardware

Print spooler, cash drawer kick and device health on the hub

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Durable spooler (M4-T04a)

`PrintSpooler.runOnce()` claims one persisted job through `PrintJobStore`, encodes its
document and invokes an injected transport. The TCP sender uses the configured host
and port (normally 9100) with a five-second timeout. Only explicitly enabled printers
are eligible; this module configures no hardware automatically.

Claims serialize jobs per printer, retain queue order across backoff, and use attempt
ownership to reject stale completions. A known failure before any write (connection
refused, printer not ready) cannot have printed, so the job stays queued and keeps
retrying after 1s, 2s, 4s… at most 60s apart, with no attempt limit in the service
(a paper change mid-rush must not fail tickets). Configuration errors no retry can fix
fail at once. Attention ("retrying") is reported from the second failure. Invalid
documents fail before transport. Any potentially written or unclassified failure becomes
UNKNOWN; an expired 60-second send lease does too. UNKNOWN jobs are not automatically
replayed, and the printer pauses after an uncertain send (15s, doubling to 2 min) until a
ready reading, a good print or a manager's action, so waiting tickets do not all go into
the same stall. Staff use the print manager's reasoned reprint after checking actual
paper; the original uncertain record is retained.

SENT records transport completion, not proof of physical printing. A TCP printer
cannot promise exactly-once paper across an ambiguous disconnect. The local fake
printer test proves one complete delivery after a known pre-write outage and no
resend after restart; it does not claim that uncertain physical output is knowable.

Queue rows survive process restart. `onAttention` is an integration hook; the POS
header and print manager expose persisted device health and job alerts (T08/T12).
No payment paths are implemented here.

## Cash drawer (M6-T11)

`DrawerKicker` runs in the same loop as the spooler, before it: one request from the register
log (`drawer_opens`) at a time, sent as its own tiny job (`encodeDrawerKick`: `ESC p` for
`escpos`, BEL for the Star profiles), never inside a ticket. One try per request: SENT (the
printer took the bytes), FAILED (refused before anything was written) or UNKNOWN (the
connection broke on the way, or a worker died holding it). Nothing is retried and nothing is
sent after the request's 15 seconds: a drawer must not open later with nobody at it. The Star
command still needs a bench check on the shop's exact model (Q-08). The development bench
counts received kicks in `logs/printer-bench-drawer.txt`.

Drawers are TCP-only. Windows queues can deliver a stored kick late; configuration and the
worker refuse them (`PRINTER_UNSUPPORTED`). M6-T11b waits on Q-08 to prove timely cancellation
on the shop's printer models. `runHardwareTurn` always runs the ticket spooler after the
drawer step, even when that step fails, so a drawer error cannot hold kitchen tickets.
The absolute opening deadline is checked after the health probe and immediately before the
TCP socket writes; connecting cannot extend it. The bench counts complete drawer commands
even if TCP splits their bytes, and resets its counter when started.

With the bench and dev hub/POS running, repeat the 1024×768 UI check from the repo root:
`pnpm --filter @cassidys/test-e2e exec node --env-file-if-exists=../../.env src/register-live.mjs --dev`
with `NODE_ENV=development` and `CARD_PAYMENTS=off`. It pairs a fresh dev terminal, assigns
the bench printer in Print manager, presses No sale twice, checks the counter, then clears
that terminal's drawer setting. Evidence is saved in `logs/register-live-report.json` and
`logs/register-*.png`. No Stripe environment file or physical printer is used.

## Running the worker (M4-T04b)

`pnpm --filter @cassidys/service-hardware start` loads the root `.env`, resolves
`LOCATION_ID` as the same location slug used by the API, and drains that location's
enabled printers. It does not create or enable printers. Shutdown waits for the
in-flight attempt; a forced stop is handled by the durable lease recovery above.
Database failures are logged without query values and the loop continues.

On Windows the start/build scripts compile `native/RawPrinter.cs` with the installed
64-bit .NET Framework compiler into ignored `dist/native/RawPrinter.exe`. The fixed
helper receives JSON on stdin and calls Winspool with datatype RAW; the queue name
and document bytes are never shell code or command-line arguments. The durable job
ID is the Windows document name. A send times out after 15 seconds; that, a helper
crash or a malformed response is UNKNOWN. A status check times out after 5 seconds. Confirmed pre-write errors can retry; partial writes cannot.
SENT means Windows accepted the job, not that paper emerged. No script execution
policy is changed. Compiler/runtime packaging and signing belong to M10 deployment.

Printer health is its own task, so a slow or hung check never holds a ticket or a drawer
kick. It runs 10 seconds after the previous round finished, checks every enabled printer
at once with 5.5 seconds per printer (just over the Windows status check's own 5), and backs off a printer whose check timed out (30 s,
then 1 min at most). It never checks a printer while a ticket is going to it, and reports
IDs, timestamps and states only.
Windows `GetPrinter` level 6 reports driver/queue status (`QUEUE_READY` is deliberately
different from physical `READY`). For confirmed Epson-compatible TCP devices only,
set `HARDWARE_ESCPOS_STATUS_IDS` to comma-separated printer UUIDs. The worker requests
`DLE EOT` status 1, 2 and 4 sequentially and checks reply framing. Before sending a
ticket it reuses a ready reading up to 15 seconds old and otherwise checks again.
Paper-out, cover-open, offline or uncertain status holds the job before any print data;
the job stays queued and retries as above. A profile mismatch
is rejected. Missing/unsupported status is UNKNOWN, never a green health claim.

The allowlist defaults empty. Star devices receive no speculative status commands;
their exact firmware/status protocol and sensor support must be confirmed in T05
(Q-08). TCP profiles without a confirmed status adapter retain transport-only
delivery semantics. Observations are persisted with monotonic timestamps; readings
older than 60 seconds become stale. See `docs/specifications/PRINTER_ALERTS.md`.

Tests include a local fake status printer, retry/shutdown behavior, injected helper
responses, native compilation and eight native API-fake scenarios. They contact no
physical printer. Model/driver bench verification is still required in T05.

## Reusable local fault bench

From the repository root, with the migrated development database and no enabled
printers in that development location:

```powershell
pnpm --filter @cassidys/service-hardware exec tsx --env-file-if-exists=../../.env src/dev-bench.ts
```

The bench checks `assertDevDatabase`, creates one temporary enabled printer on an
ephemeral `127.0.0.1` port, and runs the real status reader, spooler and health store.
Its sender refuses any other target. It does not connect to physical hardware.
Use a second terminal to inject faults:

```powershell
Set-Content -LiteralPath logs/printer-bench-mode.txt -Value paper-out
Set-Content -LiteralPath logs/printer-bench-mode.txt -Value ready
Set-Content -LiteralPath logs/printer-bench-mode.txt -Value stop
```

Other modes: `paper-low`, `cover-open`, `offline`. The POS print manager can queue a
reasoned test job. Paper-out blocks before any ticket bytes; the job stays queued and
retries (at most 60s apart), then prints on its own once the mode is back to `ready`. The byte count is recorded
in `logs/printer-bench-bytes.txt`; the printer ID/port in `logs/printer-bench.json`.
Use `stop` for normal cleanup: it disables only its own printer and retains jobs and
audit history. A forced process kill may leave that fixture enabled; inspect the
manifest and exact DEV printer before disabling it. Do not erase uncertain jobs to
make the header green. Older local helpers are superseded by this committed bench.

Primary references: [Microsoft RAW printing](https://learn.microsoft.com/en-us/windows/win32/printdocs/sending-data-directly-to-a-printer),
[GetPrinter](https://learn.microsoft.com/en-us/windows/win32/printdocs/getprinter),
[PRINTER_INFO_6](https://learn.microsoft.com/en-us/windows/win32/printdocs/printer-info-6),
[Epson DLE EOT](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/dle_eot.html).
