import type { ClaimedPrintJob } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import type { PrinterHealth } from './status';

type Printer = ClaimedPrintJob['printer'];
export type HealthProbe = (printer: Printer) => Promise<PrinterHealth>;

/**
 * A probe slower than this is given up (A3-04: a hung Windows spooler took 15 s each). It is
 * longer than the Windows status helper's own limit (WINDOWS_STATUS_TIMEOUT_MS, 5 s), so a
 * spooler that is only slow still gives its answer instead of being counted as hung (review
 * of 2026-11-19). Probes run on their own task, one per printer, so this stalls no ticket.
 */
export const PROBE_TIMEOUT_MS = 5500;
/** The longest a printer is left alone after probes that timed out. */
export const PROBE_MAX_BACKOFF_MS = 60_000;
/** States a ticket or drawer kick may be sent on. */
export const SENDABLE: ReadonlySet<PrinterHealth> = new Set(['READY', 'QUEUE_READY', 'PAPER_LOW']);

interface Entry {
  state: PrinterHealth;
  atMs: number;
  timeouts: number;
  retryAtMs: number;
}

export interface PrinterStateOptions {
  probe: HealthProbe;
  clock: Clock;
  timeoutMs?: number;
  /** A ready reading this recent is reused by the send path. */
  freshMs?: number;
  /** First pause after a timed-out probe; doubles per further timeout, up to the maximum. */
  backoffMs?: number;
  maxBackoffMs?: number;
}

/**
 * Last known state per printer, shared by the health task and the send path. One probe per
 * printer at a time, never while a ticket is going to it (many printers take one connection
 * at a time), and a printer whose probe timed out is not probed again until its pause ends.
 */
export class PrinterStateCache {
  private readonly entries = new Map<string, Entry>();
  private readonly probing = new Map<string, Promise<PrinterHealth>>();
  private readonly busy = new Set<string>();

  constructor(private readonly options: PrinterStateOptions) {}

  /** For the health task: undefined means skipped (sending, or backing off after a timeout). */
  async poll(printer: Printer): Promise<PrinterHealth | undefined> {
    if (this.busy.has(printer.id)) return undefined;
    const inFlight = this.probing.get(printer.id);
    if (inFlight) return inFlight;
    if (this.backingOff(printer.id)) return undefined;
    return this.probe(printer);
  }

  /** For the send path: a fresh ready reading is reused; anything else is checked again. */
  async beforeSend(printer: Printer): Promise<PrinterHealth> {
    const inFlight = this.probing.get(printer.id);
    if (inFlight) return inFlight;
    const entry = this.entries.get(printer.id);
    const now = this.options.clock.nowMs();
    if (entry && SENDABLE.has(entry.state) && now - entry.atMs <= (this.options.freshMs ?? 15_000))
      return entry.state;
    if (entry && this.backingOff(printer.id)) return entry.state;
    return this.probe(printer);
  }

  /** Marks the printer busy for one send so the health task leaves it alone. */
  async sending<T>(printerId: string, work: () => Promise<T>): Promise<T> {
    this.busy.add(printerId);
    try {
      return await work();
    } finally {
      this.busy.delete(printerId);
    }
  }

  private backingOff(printerId: string): boolean {
    const entry = this.entries.get(printerId);
    return entry !== undefined && this.options.clock.nowMs() < entry.retryAtMs;
  }

  private probe(printer: Printer): Promise<PrinterHealth> {
    const o = this.options;
    const run = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = Symbol('timeout');
      try {
        const result = await Promise.race([
          (async () => o.probe(printer))().catch((): PrinterHealth => 'UNKNOWN'),
          new Promise<typeof timedOut>((resolve) => {
            timer = setTimeout(() => {
              resolve(timedOut);
            }, o.timeoutMs ?? PROBE_TIMEOUT_MS);
          }),
        ]);
        const now = o.clock.nowMs();
        if (result === timedOut) {
          const timeouts = (this.entries.get(printer.id)?.timeouts ?? 0) + 1;
          const pause = Math.min(
            o.maxBackoffMs ?? PROBE_MAX_BACKOFF_MS,
            (o.backoffMs ?? 30_000) * 2 ** Math.min(16, timeouts - 1),
          );
          this.entries.set(printer.id, {
            state: 'UNKNOWN',
            atMs: now,
            timeouts,
            retryAtMs: now + pause,
          });
          return 'UNKNOWN';
        }
        this.entries.set(printer.id, { state: result, atMs: now, timeouts: 0, retryAtMs: 0 });
        return result;
      } finally {
        clearTimeout(timer);
        this.probing.delete(printer.id);
      }
    })();
    this.probing.set(printer.id, run);
    return run;
  }
}
