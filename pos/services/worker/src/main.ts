import { createDb, OutboxQueue, OutboxWorker } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { z } from 'zod';

/**
 * Durable background job runner for the hub (BLUEPRINT §7, M1-T10 skeleton).
 *
 * Realtime topics (orders, kitchen, dispatch, printers, system) are pumped by
 * the API process itself because the WebSocket hub lives there. This service
 * owns everything else that must survive a crash: printing (M4), cloud sync
 * (M8), notifications (M8), and periodic maintenance such as purging expired
 * idempotency keys. Handlers are registered here as those milestones land.
 */
const Env = z.object({
  DATABASE_URL: z.string().min(1),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(500),
  WORKER_BATCH_SIZE: z.coerce.number().int().positive().default(50),
});

async function main(): Promise<void> {
  const env = Env.safeParse(process.env);
  if (!env.success) {
    process.stderr.write(
      `worker: invalid environment:\n${env.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}\n`,
    );
    process.exitCode = 78;
    return;
  }
  const db = createDb({
    connectionString: env.data.DATABASE_URL,
    applicationName: 'cassidys-worker',
  });
  const worker = new OutboxWorker({
    queue: new OutboxQueue(db),
    clock: systemClock,
    workerId: `worker-${systemIdGen.next()}`,
    pollMs: env.data.WORKER_POLL_MS,
    batchSize: env.data.WORKER_BATCH_SIZE,
  });

  // Realtime topics belong to the API's in-process pump; leave them alone here.
  // Everything else is logged until its real handler exists (print: M4, cloud: M8).
  worker.register('*', (event) => {
    const realtimePrefixes = new Set(['orders', 'kitchen', 'dispatch', 'printers', 'system']);
    const prefix = event.topic.split('.')[0] ?? '';
    if (realtimePrefixes.has(prefix)) {
      throw new Error(`topic ${event.topic} is handled by the API's realtime pump, not the worker`);
    }
    process.stdout.write(
      `worker: no handler yet for ${event.topic}/${event.eventType} (${event.id})\n`,
    );
    throw new Error(`No handler registered for topic ${event.topic}`);
  });

  const stop = (): void => {
    void worker.stop().then(() => db.destroy());
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  process.stdout.write('worker: polling outbox\n');
  await worker.start();
}

main().catch((err: unknown) => {
  process.stderr.write(
    `worker fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exitCode = 1;
});
