import { createDb, PrintJobStore, PrinterHealthStore, RegisterStore } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { PrintSpooler } from './spooler';
import { DrawerKicker } from './drawer';
import {
  createHardwareSender,
  createHealthProbe,
  createReadyRelease,
  hardwareConfig,
  runHealthLoop,
  runWorkerLoop,
  runHardwareTurn,
} from './runtime';
import { PrinterStateCache } from './printer-state';
const config = hardwareConfig(process.env);
const db = createDb({ connectionString: config.databaseUrl, applicationName: 'cassidys-hardware' });
const controller = new AbortController();
process.once('SIGINT', () => {
  controller.abort();
});
process.once('SIGTERM', () => {
  controller.abort();
});
try {
  const location = await db
    .selectFrom('locations')
    .select('id')
    .where('slug', '=', config.location)
    .executeTakeFirstOrThrow();
  const log = (record: Record<string, unknown>) => {
    console.info(JSON.stringify(record));
  };
  const workerId = systemIdGen.next();
  // One cache for the health task and the send path: probes time out in seconds, a hung
  // printer is backed off, and a fresh reading is reused rather than probed again (A3-04).
  const states = new PrinterStateCache({
    probe: createHealthProbe(config.escposStatusIds),
    clock: systemClock,
  });
  const send = createHardwareSender({ ...config, states });
  // M6-T11: the cash drawer, through the same printers and the same one-at-a-time loop.
  const drawer = new DrawerKicker({
    store: new RegisterStore(db, systemClock, systemIdGen),
    clock: systemClock,
    locationId: location.id,
    workerId,
    send,
    onAttention: (open, status) => {
      log({ event: 'drawer_attention', drawerOpenId: open.id, printerId: open.printer_id, status });
    },
  });
  const jobs = new PrintJobStore(db);
  const worker = new PrintSpooler({
    store: jobs,
    clock: systemClock,
    locationId: location.id,
    workerId,
    send,
    onAttention: (job, status) => {
      log({ event: 'print_attention', jobId: job.id, printerId: job.printer_id, status });
    },
  });
  const health = new PrinterHealthStore(db, systemClock, systemIdGen);
  // R-104: a printer seen coming back (paper changed, cover shut, switched on) prints the
  // tickets it refused on the next turn, not after the rest of their pause (up to 60 s).
  const releaseOnReady = createReadyRelease((printerId) =>
    jobs.releaseRefusedHolds(location.id, printerId, systemClock.now()),
  );
  // A3-04: printer health is its own task; it never holds a ticket or a drawer kick.
  const healthTask = runHealthLoop({
    signal: controller.signal,
    onError: () => {
      log({ event: 'printer_health_error' });
    },
    poll: async () => {
      const printers = await db
        .selectFrom('printers')
        .selectAll()
        .where('location_id', '=', location.id)
        .where('enabled', '=', true)
        .execute();
      // All printers at once: one slow printer does not delay the others' readings. Settled,
      // not raced, so shutdown never closes the database under a reading still being saved.
      const results = await Promise.allSettled(
        printers.map(async (printer) => {
          const state = await states.poll(printer);
          // Skipped (sending, or backing off after a timeout): no new reading to record.
          if (state === undefined || controller.signal.aborted) return;
          await health.record(location.id, printer.id, state, systemClock.now());
          log({
            event: 'printer_health',
            printerId: printer.id,
            state,
            checkedAt: systemClock.nowIso(),
          });
          const released = await releaseOnReady(printer.id, state);
          if (released > 0)
            log({ event: 'print_released_on_ready', printerId: printer.id, jobs: released });
        }),
      );
      if (results.some((r) => r.status === 'rejected')) throw new Error('Health reading failed');
    },
  });
  const printTask = runWorkerLoop({
    signal: controller.signal,
    clock: systemClock,
    // The drawer first: a press at the register does not wait behind a run of tickets.
    runOnce: () =>
      runHardwareTurn({
        drawer: () => drawer.runOnce(),
        tickets: () => worker.runOnce(),
        onDrawerError: () => {
          log({ event: 'drawer_worker_error' });
        },
      }),
    onError: () => {
      log({ event: 'hardware_worker_error' });
    },
  });
  // Clean shutdown: both stop on the signal; the database closes after both have.
  await Promise.all([printTask, healthTask]);
} finally {
  await db.destroy();
}
