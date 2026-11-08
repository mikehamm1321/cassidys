import { createDb, PrintJobStore, PrinterHealthStore } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { PrintSpooler } from './spooler';
import { createHardwareSender, createHealthProbe, hardwareConfig, runWorkerLoop } from './runtime';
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
  const worker = new PrintSpooler({
    store: new PrintJobStore(db),
    clock: systemClock,
    locationId: location.id,
    workerId: systemIdGen.next(),
    send: createHardwareSender(config),
    onAttention: (job, status) => {
      log({ event: 'print_attention', jobId: job.id, printerId: job.printer_id, status });
    },
  });
  const probe = createHealthProbe(config.escposStatusIds);
  const health = new PrinterHealthStore(db, systemClock, systemIdGen);
  await runWorkerLoop({
    signal: controller.signal,
    clock: systemClock,
    runOnce: () => worker.runOnce(),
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
