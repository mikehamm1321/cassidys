import type { PrintJobStore } from '@cassidys/database';
import { type ClaimedPrintJob } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import { encodeTicket, type TicketDocument } from '@cassidys/printing';
import { DeliveryError, type PrintSender } from './transport';
export interface SpoolerOptions {
  store: PrintJobStore;
  clock: Clock;
  locationId: string;
  workerId: string;
  send: PrintSender;
  maxAttempts?: number;
  onAttention?: (job: ClaimedPrintJob, status: 'FAILED' | 'UNKNOWN' | 'QUEUED') => void;
}
export class PrintSpooler {
  constructor(private readonly options: SpoolerOptions) {
    if (!Number.isInteger(options.maxAttempts ?? 5) || (options.maxAttempts ?? 5) < 1)
      throw new Error('Invalid maximum attempts');
  }
  async runOnce(): Promise<boolean> {
    const o = this.options;
    const job = await o.store.claim(o.locationId, o.workerId, o.clock.now(), 60000);
    if (!job) return false;
    let bytes: Uint8Array;
    try {
      bytes = encodeTicket(job.document as TicketDocument, {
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
      const safe = error instanceof DeliveryError && error.phase === 'before-write';
      const status = safe ? (job.attempts < (o.maxAttempts ?? 5) ? 'QUEUED' : 'FAILED') : 'UNKNOWN';
      const code = error instanceof DeliveryError ? error.code : 'UNCLASSIFIED_DELIVERY_FAILURE';
      const now = o.clock.now();
      const due = new Date(
        now.getTime() + Math.min(60000, 1000 * 2 ** Math.min(16, job.attempts - 1)),
      );
      const settled = await o.store.settle(job, status, now, code, due);
      if (settled && (job.attempts >= 2 || status !== 'QUEUED')) o.onAttention?.(job, status);
      return true;
    }
    // A DB failure here leaves SENDING; lease recovery conservatively marks UNKNOWN.
    await o.store.settle(job, 'SENT', o.clock.now());
    return true;
  }
}
