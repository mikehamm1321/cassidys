import { createServer, type Server } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, resetAndMigrate, PrintJobStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl, fakeClock } from '@cassidys/testing';
import type { TicketDocument } from '@cassidys/printing';
import { PrintSpooler, DeliveryError, queryEscposStatus, decodeEscposStatus } from '../src/index';

/** Audit 2026-11-19 A3-06 and pinned "never resend" rules, with the real queue store. */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[hardware] no TEST_DATABASE_URL: print recovery tests skipped');
const doc: TicketDocument = {
  version: 1,
  columns: 48,
  lines: [{ text: 'KITCHEN TICKET', bold: true, invert: false, scale: 1, align: 'left' }],
  feedLines: 4,
  cut: 'partial',
};
describe.skipIf(!base)('spooler retry policy', () => {
  let db: Db, store: PrintJobStore;
  const locationId = systemIdGen.next(),
    printerId = systemIdGen.next();
  const clock = fakeClock('2026-11-19T19:00:00Z');
  const enqueue = () =>
    store.enqueue({
      id: systemIdGen.next(),
      locationId,
      printerId,
      key: systemIdGen.next(),
      document: doc,
      now: clock.now(),
    });
  const row = (id: string) =>
    db
      .selectFrom('print_jobs')
      .select(['status', 'attempts', 'last_error', 'available_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hardware_recovery'),
      max: 4,
    });
    await resetAndMigrate(db);
    store = new PrintJobStore(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'hardware-recovery',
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
        name: 'Kitchen',
        transport: 'TCP',
        profile: 'escpos',
        host: '127.0.0.1',
        port: 9,
        queue_name: null,
        enabled: true,
      })
      .execute();
  });
  beforeEach(async () => {
    await db.deleteFrom('print_jobs').execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('A3-06: a printer refusing connections through a paper change keeps the ticket queued, retrying at most a minute apart', async () => {
    const id = await enqueue();
    let sends = 0;
    const alerts: string[] = [];
    const worker = new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'paper-change',
      send: () => {
        sends++;
        return Promise.reject(new DeliveryError('before-write', 'ECONNREFUSED'));
      },
      onAttention: (_job, status) => {
        alerts.push(status);
      },
    });
    const gaps: number[] = [];
    for (let attempt = 1; attempt <= 12; attempt++) {
      expect(await worker.runOnce()).toBe(true);
      const after = await row(id);
      expect(after).toMatchObject({
        status: 'QUEUED',
        attempts: attempt,
        last_error: 'ECONNREFUSED',
      });
      const gap = after.available_at.getTime() - clock.nowMs();
      gaps.push(gap);
      // Not before it is due.
      if (gap > 1) {
        clock.advance(gap - 1);
        expect(await worker.runOnce()).toBe(false);
        clock.advance(1);
      } else clock.advance(gap);
    }
    expect(gaps).toEqual([
      1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000, 60000,
    ]);
    expect(sends).toBe(12);
    // Staff hear about it from the second failure on, and it never turns FAILED by itself.
    expect(alerts).toEqual(Array.from({ length: 11 }, () => 'QUEUED'));
  });
  it('A3-06: a configuration error that can never succeed still fails at once', async () => {
    const id = await enqueue();
    await new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'config',
      send: () => Promise.reject(new DeliveryError('before-write', 'TCP_DESTINATION_REQUIRED')),
    }).runOnce();
    expect(await row(id)).toMatchObject({ status: 'FAILED', attempts: 1 });
  });
  it('A3-05a: after an uncertain send the next ticket for that printer waits instead of going into the stall', async () => {
    const first = await enqueue();
    clock.advance(1);
    const second = await enqueue();
    let sends = 0;
    const worker = new PrintSpooler({
      store,
      clock,
      locationId,
      workerId: 'stall',
      send: () => {
        sends++;
        return sends === 1
          ? Promise.reject(new DeliveryError('after-write', 'TCP_TIMEOUT'))
          : Promise.resolve();
      },
    });
    expect(await worker.runOnce()).toBe(true);
    expect(await row(first)).toMatchObject({ status: 'UNKNOWN' });
    expect(await worker.runOnce()).toBe(false);
    clock.advance(14_999);
    expect(await worker.runOnce()).toBe(false);
    clock.advance(1);
    expect(await worker.runOnce()).toBe(true);
    expect(await row(second)).toMatchObject({ status: 'SENT' });
    expect(await row(first)).toMatchObject({ status: 'UNKNOWN' });
    expect(sends).toBe(2);
  });
  it('pinned: the database write fails after the bytes went out: UNKNOWN, never resent', async () => {
    const id = await enqueue();
    let sends = 0;
    const failingSettle = Object.create(store) as PrintJobStore;
    failingSettle.settle = (job, status, ...rest) =>
      status === 'SENT'
        ? Promise.reject(new Error('database connection lost'))
        : store.settle(job, status, ...rest);
    const worker = (s: PrintJobStore, workerId: string) =>
      new PrintSpooler({
        store: s,
        clock,
        locationId,
        workerId,
        send: () => {
          sends++;
          return Promise.resolve();
        },
      });
    await expect(worker(failingSettle, 'crashing').runOnce()).rejects.toThrow(/connection lost/);
    expect(await row(id)).toMatchObject({ status: 'SENDING' });
    clock.advance(60_001);
    // A restarted worker finds the stale send and does not replay it.
    expect(await worker(store, 'restarted').runOnce()).toBe(false);
    clock.advance(10 * 60_000);
    expect(await worker(store, 'restarted').runOnce()).toBe(false);
    expect(await row(id)).toMatchObject({ status: 'UNKNOWN', last_error: 'WORKER_LEASE_EXPIRED' });
    expect(sends).toBe(1);
  });
});

describe('pinned: a malformed status answer is never READY', () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server)
      await new Promise<void>((resolve) =>
        server?.close(() => {
          resolve();
        }),
      );
    server = undefined;
  });
  const answering = async (reply: (request: number) => number[]) => {
    server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.on('data', (bytes: Buffer) => {
        socket.write(Buffer.from(reply(bytes[2] ?? 0)));
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return queryEscposStatus('127.0.0.1', address.port);
  };
  it('three status bytes in one answer', async () => {
    expect(await answering(() => [0x12, 0x12, 0x12])).toBe('UNKNOWN');
  });
  it('one extra byte on an answer', async () => {
    expect(await answering((n) => (n === 4 ? [0x12, 0x12] : [0x12]))).toBe('UNKNOWN');
  });
  it('an extra byte in the decoded reply', () => {
    expect(decodeEscposStatus([0x12, 0x12, 0x12, 0x12])).toBe('UNKNOWN');
    expect(decodeEscposStatus([0x12, 0x12])).toBe('UNKNOWN');
  });
});
