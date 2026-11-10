import { setTimeout as delay } from 'node:timers/promises';
import type { Clock } from '@cassidys/domain';
import type { ClaimedPrintJob } from '@cassidys/database';
import { sendTcp, DeliveryError, checkSendDeadline, type PrintSender } from './transport';
import { createWindowsSender, queryWindowsStatus } from './windows';
import { queryEscposStatus, type PrinterHealth } from './status';
type Printer = ClaimedPrintJob['printer'];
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
export type HealthProbe = (printer: Printer) => Promise<PrinterHealth>;
export function createHealthProbe(escposStatusIds: ReadonlySet<string>): HealthProbe {
  return (printer) => {
    if (printer.transport === 'WINDOWS') return queryWindowsStatus(printer);
    if (escposStatusIds.has(printer.id) && printer.profile === 'escpos' && printer.host)
      return queryEscposStatus(printer.host, printer.port);
    return Promise.resolve('UNKNOWN');
  };
}
export function createHardwareSender(options: {
  escposStatusIds: ReadonlySet<string>;
  probe?: HealthProbe;
  tcp?: PrintSender;
  windows?: PrintSender;
}): PrintSender {
  const probe = options.probe ?? createHealthProbe(options.escposStatusIds);
  const windows = options.windows ?? createWindowsSender();
  return async (printer, bytes, jobId, deadline) => {
    checkSendDeadline(deadline);
    if (
      options.escposStatusIds.has(printer.id) &&
      (printer.profile !== 'escpos' || printer.transport !== 'TCP')
    )
      throw new DeliveryError('before-write', 'STATUS_PROFILE_MISMATCH');
    if (printer.transport === 'WINDOWS' || options.escposStatusIds.has(printer.id)) {
      const state = await probe(printer);
      if (!['READY', 'QUEUE_READY', 'PAPER_LOW'].includes(state))
        throw new DeliveryError('before-write', `PRINTER_${state}`);
    }
    checkSendDeadline(deadline);
    await (printer.transport === 'WINDOWS' ? windows : (options.tcp ?? sendTcp))(
      printer,
      bytes,
      jobId,
      deadline,
    );
  };
}
export async function runWorkerLoop(options: {
  signal: AbortSignal;
  clock: Clock;
  runOnce: () => Promise<boolean>;
  poll: () => Promise<void>;
  onError: () => void;
  pause?: () => Promise<void>;
}): Promise<void> {
  let nextPoll = 0;
  const stopped = () => options.signal.aborted;
  const pause =
    options.pause ??
    (() => delay(250, undefined, { signal: options.signal }).catch(() => undefined));
  while (!stopped()) {
    // M10-T06: print queued jobs back to back; pause only when there was nothing to print
    // (or an error), never between jobs: a burst of tickets drains at printer speed.
    let printed = false;
    try {
      if (options.clock.nowMs() >= nextPoll) {
        nextPoll = options.clock.nowMs() + 10000;
        await options.poll();
      }
      if (stopped()) break;
      printed = await options.runOnce();
    } catch {
      options.onError();
    }
    if (!stopped() && !printed) await pause();
  }
}
