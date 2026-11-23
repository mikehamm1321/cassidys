import { createDb } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { z } from 'zod';
import { workerLogger } from './log';
import { createOutboxRunner } from './runner';
import { startRefusal } from './start-gate';

/**
 * Durable background job runner for the hub (BLUEPRINT §7, M1-T10 skeleton).
 *
 * R-81: it refuses to start while it has no job of its own (./start-gate), and the package
 * has no script that runs it: started as it was, it took every job on the hub and failed it.
 *
 * Realtime topics (orders, kitchen, dispatch, printers, system) are pumped by
 * the API process itself because the WebSocket hub lives there. This service
 * owns everything else that must survive a crash: printing (M4), cloud sync
 * (M8), notifications (M8), and periodic maintenance such as purging expired
 * idempotency keys. Handlers are registered here as those milestones land.
 *
 * Logs go through the redacting logger (./log) and the outbox loop backs off while the
 * database is away (./runner, backlog 7).
 */
const Env = z.object({
  DATABASE_URL: z.string().min(1),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(500),
  WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(50),
});

const log = workerLogger();

async function main(): Promise<void> {
  const refusal = startRefusal();
  if (refusal !== undefined) {
    log.error({}, refusal);
    process.exitCode = 78;
    return;
  }
  const env = Env.safeParse(process.env);
  if (!env.success) {
    // Setting names and zod's reasons only: never a value (the database URL holds a password).
    log.error(
      { settings: env.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
      'worker: invalid environment',
    );
    process.exitCode = 78;
    return;
  }
  const db = createDb({
    connectionString: env.data.DATABASE_URL,
    applicationName: 'cassidys-worker',
  });
  const pump = createOutboxRunner({
    db,
    clock: systemClock,
    log,
    workerId: `worker-${systemIdGen.next()}`,
    pollMs: env.data.WORKER_POLL_MS,
    batchSize: env.data.WORKER_BATCH_SIZE,
  });

  const stop = (): void => {
    void pump.stop().then(() => db.destroy());
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  log.info({}, 'worker: polling outbox');
  await pump.start();
}

main().catch((err: unknown) => {
  log.error({ err }, 'worker fatal');
  process.exitCode = 1;
});
