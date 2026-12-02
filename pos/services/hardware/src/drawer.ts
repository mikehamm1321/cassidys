import type { ClaimedDrawerOpen, RegisterStore } from '@cassidys/database';
import type { Clock } from '@cassidys/domain';
import { encodeDrawerKick, readPrinterSettings } from '@cassidys/printing';
import { DeliveryError, type PrintSender } from './transport';

export interface DrawerKickerOptions {
  store: RegisterStore;
  clock: Clock;
  locationId: string;
  workerId: string;
  send: PrintSender;
  onAttention?: (open: ClaimedDrawerOpen, status: 'FAILED' | 'UNKNOWN') => void;
}

/** A crashed worker's claim is given up after this long (and never sent). */
const LEASE_MS = 30_000;

/**
 * M6-T11: opens the register's cash drawer through its printer's drawer port. Each request
 * in the register log gets one try: the printer took the command (SENT), refused before
 * anything was written (FAILED), or the connection broke on the way (UNKNOWN). There is no
 * second try and nothing is sent after the request's few seconds are up: a drawer must
 * never open later, with nobody standing at it. The cashier presses "No sale" again or
 * uses the key.
 */
export class DrawerKicker {
  constructor(private readonly options: DrawerKickerOptions) {}

  async runOnce(): Promise<boolean> {
    const o = this.options;
    const open = await o.store.claim(o.locationId, o.workerId, o.clock.now(), LEASE_MS);
    if (!open) return false;
    // A Windows queue can retain a kick until the printer returns, after staff leave.
    if (open.printer.transport !== 'TCP') {
      if (await o.store.settle(open, 'FAILED', o.clock.now(), 'PRINTER_UNSUPPORTED'))
        o.onAttention?.(open, 'FAILED');
      return true;
    }
    let bytes: Uint8Array;
    try {
      bytes = encodeDrawerKick(open.printer.profile, readPrinterSettings(open.printer.settings));
    } catch {
      if (await o.store.settle(open, 'FAILED', o.clock.now(), 'UNSUPPORTED_PROFILE'))
        o.onAttention?.(open, 'FAILED');
      return true;
    }
    try {
      await o.send(open.printer, bytes, open.id, {
        atMs: new Date(open.expires_at).getTime(),
        nowMs: () => o.clock.nowMs(),
      });
    } catch (error) {
      const status =
        error instanceof DeliveryError && error.phase === 'before-write' ? 'FAILED' : 'UNKNOWN';
      const code = error instanceof DeliveryError ? error.code : 'UNCLASSIFIED_DELIVERY_FAILURE';
      if (await o.store.settle(open, status, o.clock.now(), code)) o.onAttention?.(open, status);
      return true;
    }
    // A database failure here leaves SENDING; the next claim marks it UNKNOWN, never resent.
    await o.store.settle(open, 'SENT', o.clock.now());
    return true;
  }
}
