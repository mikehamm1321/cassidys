# Printer and paper alerts — M4-T12

The hardware worker records a location-scoped, timestamped observation every ten
seconds. Older or duplicate observations cannot overwrite newer ones. State changes
produce durable `printer.health` outbox events; unchanged heartbeats update freshness
without creating an event on every poll. The additive `printer_health` projection
survives restarts and never configures printer addresses.

Signed-in staff can read `/v1/printing/health`. It exposes names, safe status labels
and counts, with no printer addresses, raw device errors or other locations' data.
Manager actions still require PRINT_MANAGE and a reason/idempotency key.

The POS polls immediately after sign-in and every ten seconds. A stalled read aborts
after five seconds; a failed read removes any prior green state and reports that
printer status is unavailable. Signing out stops polling. Hardware readings older
than 60 seconds become stale. Windows QUEUE_READY, unsupported status, unobserved
hardware and stale observations never claim physical readiness.

Alert priority is hardware faults, FAILED/UNKNOWN jobs, queued work on disabled
printers, paper-low/repeated safe retries, then unknown status. Counts include all
pending jobs, even when a printer is disabled. Ordinary queued/sending work appears
as a count; two known pre-write failures raise attention. Paper-out, open cover,
offline, paused and error states are explicit faults. The header uses text and an
icon as well as color, with a persistent banner for faults/warnings. Managers can
open the print manager from the header and see each printer's last observation.

The system never automatically retries UNKNOWN output. Staff must inspect paper
before a reasoned reprint. SENT proves transport acceptance only.

**The paper check (2026-11-09, a gap found writing the M10-T09 runbooks).** A manager
records what the paper showed for a FAILED or UNKNOWN job (`POST /v1/printing/jobs/:id/check`,
PRINT_MANAGE, reason and idempotency key): **It printed** (UNKNOWN only: a failed job never
reached the printer) or **Not needed** (cancelled, served, written by hand). A reprint of an
UNKNOWN job checks the original as REPRINTED. The job keeps its status (what the hub knows
about the printer) and its record; the alert stops counting checked jobs, so a checked
uncertain job no longer keeps the light red. A checked job cannot be retried (reprint
instead), and a job can be checked once; works while the printer is disabled (nothing
prints). Migration 2026110909 (additive). No real printer status compatibility is claimed until M4-T05/Q-08.

## Orders that cannot reach the kitchen (risk R-17)

The same alert on every terminal (`GET /v1/printing/health`, state `down`) also covers two
problems that keep orders out of the kitchen, ahead of any printer state:

- **No kitchen station turned on** (a live hub only): sending would be refused (R-01), so
  it is said before anyone tries.
- **A scheduled order past its kitchen time and not sent** (its timed send failed or is
  stuck), five minutes after it was due. The message counts them and points to the order
  board.

## Verification and repeatable bench

- Fake-clock PostgreSQL tests: recovery, stale/unknown/Windows queue states, older
  observation rejection, location isolation, retry alerts, disabled-printer jobs,
  and retention of uncertain outcomes.
- HTTP tests: cashier-safe summary, no address/foreign-location leakage; manager
  permissions on control actions remain unchanged.
- UI tests: header fault navigation, manager labels, hub-loss recovery, stalled
  reads and sign-out cleanup. Hardware tests decode fake TCP responses.
- Live 1024×768 check against the hub: injected paper-out displayed in header and
  manager; two pre-write failures sent no ticket bytes; reasoned retry after ready
  sent the same job on attempt three (358 bytes). Previous uncertain fixture stayed
  visible. No horizontal overflow. Evidence: `logs/m4-printer-alert.png` and
  `logs/m4-printer-recovery.png` (local evidence, not tracked artifacts).

Use the committed bench in `services/hardware/README.md` for subsequent checks.
It guards the development database and sends only to its own loopback target.
All synthetic histories are retained; normal shutdown disables the bench printer.
