import { setTimeout as delay } from 'node:timers/promises';
import { readPrinterSettings } from '@cassidys/printing';
import type { Clock } from '@cassidys/domain';
import type { ClaimedPrintJob } from '@cassidys/database';
import { sendTcp, DeliveryError, checkSendDeadline, type PrintSender } from './transport';
import {
  createWindowsSender,
  queryWindowsStatus,
  runWindowsHelper,
  type WindowsRunner,
} from './windows';
import { queryEscposStatus, type PrinterHealth } from './status';
import { SENDABLE, type HealthProbe, type PrinterStateCache } from './printer-state';
export type { HealthProbe } from './printer-state';
/** A drawer fault must not stop kitchen tickets; neither queue starves the other. */
export async function runHardwareTurn(options: {
  drawer: () => Promise<boolean>;
  tickets: () => Promise<boolean>;
  onDrawerError: (error: unknown) => void;
}): Promise<boolean> {
  let drawerWorked = false;
  try {
    drawerWorked = await options.drawer();
  } catch (error) {
    options.onDrawerError(error);
  }
  const ticketWorked = await options.tickets();
  return drawerWorked || ticketWorked;
}

export function hardwareConfig(env: Record<string, string | undefined>) {
  const databaseUrl = env['DATABASE_URL'],
    location = env['LOCATION_ID'];
  if (!databaseUrl || !location) throw new Error('DATABASE_URL and LOCATION_ID required');
  try {
    if (!['postgres:', 'postgresql:'].includes(new URL(databaseUrl).protocol)) throw new Error();
  } catch {
    throw new Error('Invalid database configuration');
  }
  const ids = (env['HARDWARE_ESCPOS_STATUS_IDS'] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  if (ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))
    throw new Error('Invalid status printer IDs');
  return { databaseUrl, location, escposStatusIds: new Set(ids) };
}
/**
 * Is this printer asked for its status (paper, cover) before a send? Its own setting in the
 * printers file (`"statusCheck": true`, since 2026-11-23), or the older list of ids in
 * HARDWARE_ESCPOS_STATUS_IDS.
 */
export function asksStatus(
  printer: { id: string; settings?: unknown },
  escposStatusIds: ReadonlySet<string>,
): boolean {
  return (
    escposStatusIds.has(printer.id) || readPrinterSettings(printer.settings).statusCheck === true
  );
}
export function createHealthProbe(
  escposStatusIds: ReadonlySet<string>,
  windowsRunner: WindowsRunner = runWindowsHelper,
): HealthProbe {
  return (printer) => {
    if (printer.transport === 'WINDOWS') return queryWindowsStatus(printer, windowsRunner);
    if (asksStatus(printer, escposStatusIds) && printer.profile === 'escpos' && printer.host)
      return queryEscposStatus(printer.host, printer.port);
    return Promise.resolve('UNKNOWN');
  };
}
export function createHardwareSender(options: {
  escposStatusIds: ReadonlySet<string>;
  probe?: HealthProbe;
  /** The service's shared cache (A3-04): reuse fresh readings, time out and back off. */
  states?: PrinterStateCache;
  tcp?: PrintSender;
  windows?: PrintSender;
}): PrintSender {
  const probe = options.probe ?? createHealthProbe(options.escposStatusIds);
  const states = options.states;
  const check = states
    ? (printer: ClaimedPrintJob['printer']) => states.beforeSend(printer)
    : probe;
  const windows = options.windows ?? createWindowsSender();
  const send: PrintSender = async (printer, bytes, jobId, deadline) => {
    checkSendDeadline(deadline);
    if (
      asksStatus(printer, options.escposStatusIds) &&
      (printer.profile !== 'escpos' || printer.transport !== 'TCP')
    )
      throw new DeliveryError('before-write', 'STATUS_PROFILE_MISMATCH');
    if (printer.transport === 'WINDOWS' || asksStatus(printer, options.escposStatusIds)) {
      const state = await check(printer);
      if (!SENDABLE.has(state)) throw new DeliveryError('before-write', `PRINTER_${state}`);
    }
    checkSendDeadline(deadline);
    await (printer.transport === 'WINDOWS' ? windows : (options.tcp ?? sendTcp))(
      printer,
      bytes,
      jobId,
      deadline,
    );
  };
  return states
    ? (printer, bytes, jobId, deadline) =>
        states.sending(printer.id, () => send(printer, bytes, jobId, deadline))
    : send;
}
/**
 * R-104: follows each printer's health readings and calls `release` once when one changes
 * from a state nothing may be sent on to one that may (SENDABLE), so tickets refused before a
 * byte was written go on the next turn instead of after the rest of their pause. A skipped
 * reading (undefined) is no reading; the first reading after a start has nothing to compare
 * with and releases nothing. If `release` fails, the change is seen again on the next reading.
 */
export function createReadyRelease(
  release: (printerId: string) => Promise<number>,
): (printerId: string, state: PrinterHealth | undefined) => Promise<number> {
  const last = new Map<string, PrinterHealth>();
  return async (printerId, state) => {
    if (state === undefined) return 0;
    const before = last.get(printerId);
    last.set(printerId, state);
    if (before === undefined || SENDABLE.has(before) || !SENDABLE.has(state)) return 0;
    try {
      return await release(printerId);
    } catch (error) {
      if (last.get(printerId) === state) last.set(printerId, before);
      throw error;
    }
  };
}
const abortableDelay = (ms: number, signal: AbortSignal) =>
  delay(ms, undefined, { signal }).catch(() => undefined);
/**
 * Prints and opens drawers. `poll`, if given, runs between turns (the development bench);
 * the service runs printer health as its own task instead (runHealthLoop, A3-04).
 */
export async function runWorkerLoop(options: {
  signal: AbortSignal;
  clock: Clock;
  runOnce: () => Promise<boolean>;
  poll?: () => Promise<void>;
  onError: () => void;
  pause?: () => Promise<void>;
}): Promise<void> {
  let nextPoll = 0;
  const stopped = () => options.signal.aborted;
  const pause = options.pause ?? (() => abortableDelay(250, options.signal));
  while (!stopped()) {
    // M10-T06: print queued jobs back to back; pause only when there was nothing to print
    // (or an error), never between jobs: a burst of tickets drains at printer speed.
    let printed = false;
    try {
      if (options.poll && options.clock.nowMs() >= nextPoll) {
        try {
          await options.poll();
        } finally {
          // From when the poll finished: a slow poll must not run again after one ticket.
          nextPoll = options.clock.nowMs() + 10000;
        }
      }
      if (stopped()) break;
      printed = await options.runOnce();
    } catch {
      options.onError();
    }
    if (!stopped() && !printed) await pause();
  }
}
/**
 * A3-04: printer health on its own task, so a slow or hung probe never holds a ticket or a
 * drawer kick. The next poll is scheduled from when the last one finished. Stops with the
 * signal once the poll in progress returns (probes time out in seconds).
 */
export async function runHealthLoop(options: {
  signal: AbortSignal;
  poll: () => Promise<void>;
  onError: (error: unknown) => void;
  intervalMs?: number;
  pause?: (ms: number) => Promise<void>;
}): Promise<void> {
  const interval = options.intervalMs ?? 10000;
  const pause = options.pause ?? ((ms: number) => abortableDelay(ms, options.signal));
  const stopped = () => options.signal.aborted;
  while (!stopped()) {
    try {
      await options.poll();
    } catch (error) {
      options.onError(error);
    }
    if (stopped()) break;
    await pause(interval);
  }
}
