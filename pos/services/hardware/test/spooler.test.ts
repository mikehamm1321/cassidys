import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, resetAndMigrate, PrintJobStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl, fakeClock } from '@cassidys/testing';
import { encodeTicket, type TicketDocument } from '@cassidys/printing';
import { PrintSpooler, DeliveryError, sendTcp } from '../src/index';
const base = testDatabaseBaseUrl();
if (!base) console.warn('[hardware] no TEST_DATABASE_URL: spooler integration tests skipped');
const doc: TicketDocument = {
  version: 1,
  columns: 48,
  lines: [{ text: 'TEST TICKET', bold: true, invert: false, scale: 1, align: 'left' }],
  feedLines: 4,
  cut: 'partial',
};
describe.skipIf(!base)('spooler with a fake TCP printer', () => {
  let db: Db, store: PrintJobStore, server: Server;
  let port = 0;
  const received: Buffer[] = [];
  const locationId = systemIdGen.next(),
    printerId = systemIdGen.next();
  const clock = fakeClock('2026-11-07T19:00:00Z');
  const listen = async () => {
    server = createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (b) => chunks.push(Buffer.from(b)));
      socket.on('end', () => received.push(Buffer.concat(chunks)));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fake port');
    port = address.port;
  };
  const close = async () => {
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((e) => {
          if (e) reject(e);
          else resolve();
        }),
      );
  };
  const enqueue = async () =>
    store.enqueue({
      id: systemIdGen.next(),
      locationId,
      printerId,
      key: systemIdGen.next(),
      document: doc,
      now: clock.now(),
    });
  beforeAll(async () => {
    await listen();
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hardware'),
      max: 5,
    });
    await resetAndMigrate(db);
    store = new PrintJobStore(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'hardware-test',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: locationId,
        name: 'Fake',
        transport: 'TCP',
        profile: 'escpos',
        host: '127.0.0.1',
        port,
        queue_name: null,
        enabled: true,
      })
      .execute();
  });
  beforeEach(async () => {
    await db.deleteFrom('print_jobs').execute();
    received.length = 0;
  });
  afterAll(async () => {
    await close();
    await db.destroy();
  });
  it('recovers from a refused connection, sends once and stays sent after worker restart', async () => {
    const id = await enqueue();
    await close();
    const worker = new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'worker-a',
      send: sendTcp,
    });
    expect(await worker.runOnce()).toBe(true);
    expect(
      await db
        .selectFrom('print_jobs')
        .select(['status', 'attempts'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'QUEUED', attempts: 1 });
    await listen();
    expect(await worker.runOnce()).toBe(false);
    clock.advance(1000);
    expect(await worker.runOnce()).toBe(true);
    await expect.poll(() => received.length).toBe(1);
    expect(received[0]).toEqual(Buffer.from(encodeTicket(doc, { profile: 'escpos' })));
    const restarted = new PrintSpooler({
      store: new PrintJobStore(db),
      clock,
      locationId,
      workerId: 'worker-b',
      send: sendTcp,
    });
    expect(await restarted.runOnce()).toBe(false);
    expect(received).toHaveLength(1);
    expect(
      await db
        .selectFrom('print_jobs')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'SENT' });
  });
  it('cuts and feeds as this printer’s own entry in the printers file says', async () => {
    const ending = async (): Promise<number[]> => {
      await enqueue();
      const worker = new PrintSpooler({ store, clock, locationId, workerId: 'w', send: sendTcp });
      expect(await worker.runOnce()).toBe(true);
      await expect.poll(() => received.length).toBe(1);
      const bytes = [...(received[0] ?? Buffer.alloc(0))];
      await db.deleteFrom('print_jobs').execute();
      received.length = 0;
      return bytes;
    };
    const asBuilt = await ending();
    // The feed (ESC d n) and the cut (GS V m 0) are the last seven bytes of an ESC/POS ticket.
    expect(asBuilt.slice(-4)[0]).toBe(29);
    await db
      .updateTable('printers')
      .set({ settings: JSON.stringify({ cut: 'none', feedLines: 1 }) })
      .where('id', '=', printerId)
      .execute();
    try {
      const mine = await ending();
      // No cut command, one line of feed; everything before the feed is the same ticket.
      expect(mine.slice(-3)).toEqual([27, 100, 1]);
      expect(mine.slice(0, -3)).toEqual(asBuilt.slice(0, -7));
    } finally {
      await db
        .updateTable('printers')
        .set({ settings: '{}' })
        .where('id', '=', printerId)
        .execute();
    }
  });

  it('does not replay a possibly written job and raises attention', async () => {
    const id = await enqueue();
    const alerts: string[] = [];
    const worker = new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'uncertain',
      send: () => Promise.reject(new DeliveryError('after-write', 'SOCKET_LOST')),
      onAttention: (j) => {
        alerts.push(j.id);
      },
    });
    await worker.runOnce();
    clock.advance(60000);
    expect(await worker.runOnce()).toBe(false);
    expect(alerts).toEqual([id]);
    expect(
      await db
        .selectFrom('print_jobs')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'UNKNOWN' });
  });
  it('alerts after two safe failures and stops at the retry limit', async () => {
    const id = await enqueue();
    const alerts: string[] = [];
    const worker = new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'retry',
      maxAttempts: 3,
      send: () => Promise.reject(new DeliveryError('before-write', 'OFFLINE')),
      onAttention: (j) => {
        alerts.push(j.id);
      },
    });
    await worker.runOnce();
    clock.advance(1000);
    await worker.runOnce();
    expect(alerts).toEqual([id]);
    clock.advance(2000);
    await worker.runOnce();
    expect(
      await db
        .selectFrom('print_jobs')
        .select(['status', 'attempts'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'FAILED', attempts: 3 });
  });
  it('marks invalid documents failed without calling the transport', async () => {
    await store.enqueue({
      id: systemIdGen.next(),
      locationId,
      printerId,
      key: 'invalid',
      document: { bad: true },
      now: clock.now(),
    });
    let sends = 0;
    await new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'invalid',
      send: () => {
        sends++;
        return Promise.resolve();
      },
    }).runOnce();
    expect(sends).toBe(0);
    expect(
      await db
        .selectFrom('print_jobs')
        .select('status')
        .where('job_key', '=', 'invalid')
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'FAILED' });
  });
});
