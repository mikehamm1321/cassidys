import type { PrintJobStore } from '@cassidys/database';
import { type ClaimedPrintJob } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import {
  encodeTicket,
  readPrinterSettings,
  withPrinterSettings,
  type TicketDocument,
} from '@cassidys/printing';
import { DeliveryError, type PrintSender } from './transport';
export interface SpoolerOptions {
  store: PrintJobStore;
  clock: Clock;
  locationId: string;
  workerId: string;
  send: PrintSender;
  /**
   * Optional cap on tries for known-unsent failures. Unset (the service): such a job stays
   * QUEUED and keeps retrying, because nothing reached the printer and a paper change or a
   * restart must not turn tickets FAILED (A3-06). Staff see it as "retrying" from try two.
   */
  maxAttempts?: number;
  onAttention?: (job: ClaimedPrintJob, status: 'FAILED' | 'UNKNOWN' | 'QUEUED') => void;
}
/** Known-unsent failures from configuration that no retry can fix: FAILED at once. */
export const PERMANENT_DELIVERY_CODES: ReadonlySet<string> = new Set([
  'TCP_DESTINATION_REQUIRED',
  'WINDOWS_QUEUE_REQUIRED',
  'WINDOWS_REQUIRED',
  'WINDOWS_INVALID_REQUEST',
  'STATUS_PROFILE_MISMATCH',
]);
export const RETRY_MAX_DELAY_MS = 60_000;
export class PrintSpooler {
  constructor(private readonly options: SpoolerOptions) {
    const max = options.maxAttempts;
    if (max !== undefined && (!Number.isInteger(max) || max < 1))
      throw new Error('Invalid maximum attempts');
  }
  async runOnce(): Promise<boolean> {
    const o = this.options;
    const job = await o.store.claim(o.locationId, o.workerId, o.clock.now(), 60000);
    if (!job) return false;
    let bytes: Uint8Array;
    try {
      // This printer's own cut and feed, when its entry in the printers file sets them.
      const settings = readPrinterSettings(job.printer.settings);
      bytes = encodeTicket(withPrinterSettings(job.document as TicketDocument, settings), {
        profile: job.printer.profile,
        widthDots: job.printer.width_dots,
      });
    } catch {
      if (await o.store.settle(job, 'FAILED', o.clock.now(), 'INVALID_DOCUMENT'))
        o.onAttention?.(job, 'FAILED');
      return true;
    }
    try {
      await o.send(job.printer, bytes, job.id);
    } catch (error) {
      const code = error instanceof DeliveryError ? error.code : 'UNCLASSIFIED_DELIVERY_FAILURE';
      const safe = error instanceof DeliveryError && error.phase === 'before-write';
      const status = !safe
        ? 'UNKNOWN'
        : PERMANENT_DELIVERY_CODES.has(code) ||
            (o.maxAttempts !== undefined && job.attempts >= o.maxAttempts)
          ? 'FAILED'
          : 'QUEUED';
      const now = o.clock.now();
      const due = new Date(
        now.getTime() + Math.min(RETRY_MAX_DELAY_MS, 1000 * 2 ** Math.min(16, job.attempts - 1)),
      );
      // UNKNOWN: the store pauses this printer instead (A3-05a); it is never resent.
      const settled =
        status === 'QUEUED'
          ? await o.store.settle(job, status, now, code, due)
          : await o.store.settle(job, status, now, code);
      if (settled && (job.attempts >= 2 || status !== 'QUEUED')) o.onAttention?.(job, status);
      return true;
    }
    // A DB failure here leaves SENDING; lease recovery conservatively marks UNKNOWN.
    await o.store.settle(job, 'SENT', o.clock.now());
    return true;
  }
}
