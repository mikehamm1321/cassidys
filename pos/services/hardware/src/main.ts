import { createDb, PrintJobStore, PrinterHealthStore, RegisterStore } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { PrintSpooler } from './spooler';
import { DrawerKicker } from './drawer';
import {
  createHardwareSender,
  createHealthProbe,
  hardwareConfig,
  runWorkerLoop,
  runHardwareTurn,
} from './runtime';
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
  const send = createHardwareSender(config);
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
  const worker = new PrintSpooler({
    store: new PrintJobStore(db),
    clock: systemClock,
    locationId: location.id,
    workerId,
    send,
    onAttention: (job, status) => {
      log({ event: 'print_attention', jobId: job.id, printerId: job.printer_id, status });
    },
  });
  const probe = createHealthProbe(config.escposStatusIds);
  const health = new PrinterHealthStore(db, systemClock, systemIdGen);
  await runWorkerLoop({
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
    poll: async () => {
      const printers = await db
        .selectFrom('printers')
        .selectAll()
        .where('location_id', '=', location.id)
        .where('enabled', '=', true)
        .execute();
      for (const printer of printers) {
        if (controller.signal.aborted) break;
        const state = await probe(printer);
        await health.record(location.id, printer.id, state, systemClock.now());
        log({
          event: 'printer_health',
          printerId: printer.id,
          state,
          checkedAt: systemClock.nowIso(),
        });
      }
    },
  });
} finally {
  await db.destroy();
}
