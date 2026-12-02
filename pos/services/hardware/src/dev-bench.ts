/** Reusable local-only paper/status fault bench. See README; never imports shop configuration. */
import { createServer } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  assertDevDatabase,
  createDb,
  PrinterHealthStore,
  PrintJobStore,
  RegisterStore,
} from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { PrintSpooler } from './spooler';
import { DrawerKicker } from './drawer';
import {
  createHardwareSender,
  createHealthProbe,
  runHealthLoop,
  runWorkerLoop,
  runHardwareTurn,
} from './runtime';
import { PrinterStateCache } from './printer-state';
import { DeliveryError } from './transport';
import { benchStatusReply, BenchDrawerCommand, type BenchMode } from './dev-bench-protocol';

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) throw new Error('DATABASE_URL required');
assertDevDatabase(databaseUrl, process.env['NODE_ENV']);
const db = createDb({
  connectionString: databaseUrl,
  applicationName: 'cassidys-dev-printer-bench',
});
const logs = new URL('../../../logs/', import.meta.url);
mkdirSync(logs, { recursive: true });
const modeFile = new URL('printer-bench-mode.txt', logs);
const manifest = new URL('printer-bench.json', logs);
const controller = new AbortController();
let printerId: string | undefined;
let received = 0;
// M6-T11: how many times the loopback printer was told to open its cash drawer (ESC p).
let drawerKicks = 0;
const mode = (): BenchMode => {
  const value = readFileSync(modeFile, 'utf8').trim();
  if (!['ready', 'paper-out', 'paper-low', 'cover-open', 'offline', 'stop'].includes(value))
    throw new Error('Invalid printer bench mode');
  return value as BenchMode;
};
const server = createServer((socket) => {
  const command = new BenchDrawerCommand();
  let buffer = Buffer.alloc(0),
    kind: 'unknown' | 'status' | 'print' = 'unknown';
  socket.on('error', () => undefined);
  socket.on('end', () => {
    if (kind === 'print' && command.isKick()) {
      drawerKicks += 1;
      writeFileSync(new URL('printer-bench-drawer.txt', logs), String(drawerKicks));
    }
  });
  socket.on('data', (bytes: Buffer) => {
    buffer = Buffer.concat([buffer, bytes]);
    if (kind === 'unknown') kind = buffer[0] === 16 ? 'status' : 'print';
    if (kind === 'print') {
      command.receive([...buffer]);
      received += buffer.length;
      buffer = Buffer.alloc(0);
      writeFileSync(new URL('printer-bench-bytes.txt', logs), String(received));
      return;
    }
    while (buffer.length >= 3) {
      let current: BenchMode;
      try {
        current = mode();
      } catch {
        socket.destroy();
        return;
      }
      const reply = benchStatusReply(current, [...buffer.subarray(0, 3)]);
      buffer = buffer.subarray(3);
      if (reply === undefined) {
        socket.destroy();
        return;
      }
      socket.write(Buffer.from([reply]));
    }
  });
});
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
    .where('slug', '=', process.env['LOCATION_ID'] ?? 'loc_main')
    .executeTakeFirstOrThrow();
  const enabled = await db
    .selectFrom('printers')
    .select('id')
    .where('location_id', '=', location.id)
    .where('enabled', '=', true)
    .execute();
  if (enabled.length)
    throw new Error('Bench requires no enabled printers in this development location');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  const id = systemIdGen.next();
  printerId = id;
  await db
    .insertInto('printers')
    .values({
      id,
      location_id: location.id,
      name: 'DEV printer bench (loopback)',
      profile: 'escpos',
      transport: 'TCP',
      host: '127.0.0.1',
      port: address.port,
      enabled: true,
    })
    .execute();
  writeFileSync(modeFile, 'ready');
  writeFileSync(new URL('printer-bench-drawer.txt', logs), '0');
  writeFileSync(manifest, JSON.stringify({ printerId: id, port: address.port }));
  const printer = await db
    .selectFrom('printers')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  const states = new PrinterStateCache({
    probe: createHealthProbe(new Set([id])),
    clock: systemClock,
  });
  const health = new PrinterHealthStore(db, systemClock, systemIdGen);
  const send = createHardwareSender({ escposStatusIds: new Set([id]), states });
  const worker = new PrintSpooler({
    store: new PrintJobStore(db),
    clock: systemClock,
    locationId: location.id,
    workerId: `bench-${id}`,
    send: async (target, bytes, jobId) => {
      if (target.id !== id || target.host !== '127.0.0.1' || target.port !== address.port)
        throw new DeliveryError('before-write', 'BENCH_REFUSES_OTHER_TARGET');
      await send(target, bytes, jobId);
    },
  });
  const drawer = new DrawerKicker({
    store: new RegisterStore(db, systemClock, systemIdGen),
    clock: systemClock,
    locationId: location.id,
    workerId: `bench-${id}`,
    send: async (target, bytes, openId, deadline) => {
      if (target.id !== id || target.host !== '127.0.0.1' || target.port !== address.port)
        throw new DeliveryError('before-write', 'BENCH_REFUSES_OTHER_TARGET');
      await send(target, bytes, openId, deadline);
    },
  });
  console.info(
    `Development loopback printer ${id}. Set logs/printer-bench-mode.txt; use stop for cleanup.`,
  );
  // Same shape as the service: health on its own task (A3-04).
  const healthTask = runHealthLoop({
    signal: controller.signal,
    onError: () => {
      console.error('Bench health check failed; check mode and local database');
    },
    poll: async () => {
      if (mode() === 'stop') {
        controller.abort();
        return;
      }
      const state = await states.poll(printer);
      if (state !== undefined) await health.record(location.id, id, state, systemClock.now());
    },
  });
  await runWorkerLoop({
    signal: controller.signal,
    clock: systemClock,
    onError: () => {
      console.error('Bench iteration failed; check mode and local database');
    },
    runOnce: async () => {
      if (mode() === 'stop') {
        controller.abort();
        return false;
      }
      return runHardwareTurn({
        drawer: () => drawer.runOnce(),
        tickets: () => worker.runOnce(),
        onDrawerError: () => {
          console.error('Bench drawer step failed; tickets will still run');
        },
      });
    },
  });
  await healthTask;
} finally {
  if (printerId)
    await db
      .updateTable('printers')
      .set({ enabled: false })
      .where('id', '=', printerId)
      .where('name', '=', 'DEV printer bench (loopback)')
      .execute();
  server.close();
  await db.destroy();
}
