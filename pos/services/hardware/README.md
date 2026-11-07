# @cassidys/service-hardware

Print spooler, cash drawer kick and device health on the hub

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Durable spooler (M4-T04a)

`PrintSpooler.runOnce()` claims one persisted job through `PrintJobStore`, encodes its
document and invokes an injected transport. The TCP sender uses the configured host
and port (normally 9100) with a five-second timeout. Only explicitly enabled printers
are eligible; this module configures no hardware automatically.

Claims serialize jobs per printer, retain queue order across backoff, and use attempt
ownership to reject stale completions. A known failure before any write retries after
1s, 2s, 4s… up to 60s (five attempts by default). Attention is reported after two
failures. Invalid documents fail before transport. Any potentially written or
unclassified failure becomes UNKNOWN; an expired 60-second send lease does too.
UNKNOWN jobs are not automatically replayed. Staff reconciliation/reprint is M4-T08.

SENT records transport completion, not proof of physical printing. A TCP printer
cannot promise exactly-once paper across an ambiguous disconnect. The local fake
printer test proves one complete delivery after a known pre-write outage and no
resend after restart; it does not claim that uncertain physical output is knowable.

Queue rows survive process restart. `onAttention` is an integration hook; visible
alerts and print-manager UI arrive in T08/T12.
No drawer commands or payment paths are implemented here.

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
ID is the Windows document name. A 15-second timeout, helper crash or malformed
response is UNKNOWN. Confirmed pre-write errors can retry; partial writes cannot.
SENT means Windows accepted the job, not that paper emerged. No script execution
policy is changed. Compiler/runtime packaging and signing belong to M10 deployment.

Health polling runs every ten seconds and reports IDs, timestamps and states only.
Windows `GetPrinter` level 6 reports driver/queue status (`QUEUE_READY` is deliberately
different from physical `READY`). For confirmed Epson-compatible TCP devices only,
set `HARDWARE_ESCPOS_STATUS_IDS` to comma-separated printer UUIDs. The worker requests
`DLE EOT` status 1, 2 and 4 sequentially, checks reply framing, and checks again before
sending a ticket. Paper-out, cover-open, offline or uncertain status holds the job
before any print data; the usual backoff and failure limit apply. A profile mismatch
is rejected. Missing/unsupported status is UNKNOWN, never a green health claim.

The allowlist defaults empty. Star devices receive no speculative status commands;
their exact firmware/status protocol and sensor support must be confirmed in T05
(Q-08). TCP profiles without a confirmed status adapter retain transport-only
delivery semantics. Health persistence and visible staff alerts are T08/T12.

Tests include a local fake status printer, retry/shutdown behavior, injected helper
responses, native compilation and eight native API-fake scenarios. They contact no
physical printer. Model/driver bench verification is still required in T05.

Primary references: [Microsoft RAW printing](https://learn.microsoft.com/en-us/windows/win32/printdocs/sending-data-directly-to-a-printer),
[GetPrinter](https://learn.microsoft.com/en-us/windows/win32/printdocs/getprinter),
[PRINTER_INFO_6](https://learn.microsoft.com/en-us/windows/win32/printdocs/printer-info-6),
[Epson DLE EOT](https://download4.epson.biz/sec_pubs/pos/reference_en/escpos/dle_eot.html).
