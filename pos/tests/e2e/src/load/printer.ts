/**
 * The print service for the rush: the real spooler and cash-drawer worker from
 * services/hardware, in the runner's process (a hub crash does not stop it, as on the shop
 * PC where it is its own service), sending to a fake printer instead of TCP 9100.
 *
 * The fake printer can be switched off (every send fails before a byte is written: the
 * spooler must keep the job and retry, then mark it FAILED) and can drop the connection
 * after writing the next ticket (the spooler must mark it UNKNOWN and never resend it).
 * It records every byte stream it accepted by job id, so a ticket printed twice is seen.
 */
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PrintJobStore, RegisterStore, type Db } from '@cassidys/database';
import type { SimClock } from './sim-clock';

const HARDWARE = join(
  fileURLToPath(new URL('../../../../', import.meta.url)),
  'services',
  'hardware',
  'src',
);

type Sender = (printer: unknown, bytes: Uint8Array, jobId: string) => Promise<void>;
interface Worker {
  runOnce: () => Promise<boolean>;
}

export class FakePrinter {
  up = true;
  /** Tickets whose connection drops after the bytes went out. */
  dropAfterWrite = 0;
  /** Job id -> times its bytes were accepted (written in full). */
  readonly accepted = new Map<string, number>();
  /** Job ids whose bytes went out before the connection dropped (may be on paper). */
  readonly maybePrinted = new Set<string>();
  refused = 0;
  private DeliveryError:
    (new (phase: 'before-write' | 'after-write', code: string) => Error) | undefined;

  async load(): Promise<void> {
    const transport = (await import(pathToFileURL(join(HARDWARE, 'transport.ts')).href)) as {
      DeliveryError: new (phase: 'before-write' | 'after-write', code: string) => Error;
    };
    this.DeliveryError = transport.DeliveryError;
  }

  readonly send: Sender = (_printer, _bytes, jobId) => {
    const E = this.DeliveryError;
    if (!E) return Promise.reject(new Error('printer not loaded'));
    if (!this.up) {
      this.refused += 1;
      return Promise.reject(new E('before-write', 'CONNECTION_REFUSED'));
    }
    if (this.dropAfterWrite > 0) {
      this.dropAfterWrite -= 1;
      this.maybePrinted.add(jobId);
      return Promise.reject(new E('after-write', 'CONNECTION_RESET'));
    }
    this.accepted.set(jobId, (this.accepted.get(jobId) ?? 0) + 1);
    return Promise.resolve();
  };
}

/** Runs the spooler and drawer worker until stopped, one job at a time, like the service. */
export async function startPrintService(input: {
  db: Db;
  clock: SimClock;
  locationId: string;
  printer: FakePrinter;
}): Promise<{ stop: () => Promise<void>; errors: () => number }> {
  const spoolerModule = (await import(pathToFileURL(join(HARDWARE, 'spooler.ts')).href)) as {
    PrintSpooler: new (options: Record<string, unknown>) => Worker;
  };
  const drawerModule = (await import(pathToFileURL(join(HARDWARE, 'drawer.ts')).href)) as {
    DrawerKicker: new (options: Record<string, unknown>) => Worker;
  };
  const ids = { next: () => crypto.randomUUID() };
  const common = {
    clock: input.clock,
    locationId: input.locationId,
    workerId: crypto.randomUUID(),
    send: input.printer.send,
  };
  const spooler = new spoolerModule.PrintSpooler({ ...common, store: new PrintJobStore(input.db) });
  const drawer = new drawerModule.DrawerKicker({
    ...common,
    store: new RegisterStore(input.db, input.clock, ids as never),
  });
  const state = { stopped: false };
  let errors = 0;
  const loop = (async () => {
    while (!state.stopped) {
      let worked = false;
      try {
        worked = (await drawer.runOnce()) || worked;
        worked = (await spooler.runOnce()) || worked;
      } catch {
        errors += 1;
      }
      if (!worked) await new Promise((r) => setTimeout(r, 40));
    }
  })();
  return {
    stop: async () => {
      state.stopped = true;
      await loop;
    },
    errors: () => errors,
  };
}
