import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDb,
  resetAndMigrate,
  PrintJobStore,
  RegisterStore,
  DRAWER_OPEN_WINDOW_MS,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl, fakeClock } from '@cassidys/testing';
import { DeliveryError, DrawerKicker, PrintSpooler, sendTcp, type PrintSender } from '../src/index';
import { runHardwareTurn } from '../src/runtime';

/**
 * M6-T11: the hardware service opens the cash drawer through the printer's drawer port. One
 * try per request, within seconds or never; every outcome is written back to the register log.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[hardware] no TEST_DATABASE_URL: drawer integration tests skipped');

describe.skipIf(!base)('drawer kick with a fake TCP printer', () => {
  let db: Db, register: RegisterStore, server: Server;
  let port = 0;
  const received: Buffer[] = [];
  const locationId = systemIdGen.next(),
    printerId = systemIdGen.next(),
    deviceId = systemIdGen.next(),
    employeeId = systemIdGen.next();
  const clock = fakeClock('2026-11-10T20:00:00Z');
  const noSale = () =>
    register.noSale(
      locationId,
      {},
      { actor: { employeeId, deviceId }, key: systemIdGen.next(), canNoSale: true },
    );
  const kicker = (send: PrintSender = sendTcp, onAttention?: (status: string) => void) =>
    new DrawerKicker({
      store: register,
      clock,
      locationId,
      workerId: 'test-worker',
      send,
      ...(onAttention
        ? {
            onAttention: (_open, status) => {
              onAttention(status);
            },
          }
        : {}),
    });
  const row = (id: string) =>
    db
      .selectFrom('drawer_opens')
      .select(['status', 'last_error', 'attempts', 'sent_at'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const arrived = async (count: number) => {
    for (let i = 0; i < 200 && received.length < count; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    return received.map((b) => b.toString('hex'));
  };

  beforeAll(async () => {
    server = createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (b) => chunks.push(Buffer.from(b)));
      socket.on('end', () => received.push(Buffer.concat(chunks)));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fake port');
    port = address.port;
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hardware_drawer'),
      max: 5,
    });
    await resetAndMigrate(db);
    register = new RegisterStore(db, clock, systemIdGen);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'drawer-test',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({}),
      })
      .execute();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: locationId,
        name: 'Receipt',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        port,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Front',
        token_hash: 'x',
        drawer_printer_id: printerId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: employeeId,
        location_id: locationId,
        display_name: 'Sam',
        role_id: 'CASHIER',
        pin_hash: 'x',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
  });
  beforeEach(() => {
    received.length = 0;
  });
  afterAll(async () => {
    await db.destroy();
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  });

  it('with nothing asked for, sends nothing', async () => {
    expect(await kicker().runOnce()).toBe(false);
    expect(received).toEqual([]);
  });

  it('sends exactly the drawer command, once, and records that the printer took it', async () => {
    const open = await noSale();
    expect(await kicker().runOnce()).toBe(true);
    expect(await arrived(1)).toEqual(['1b700019fa']);
    expect(await row(open.drawerOpenId)).toMatchObject({
      status: 'SENT',
      attempts: 1,
      last_error: null,
    });
    // Nothing is left to send: the drawer does not open twice for one press.
    expect(await kicker().runOnce()).toBe(false);
    expect(received).toHaveLength(1);
  });

  it('uses this printer’s own pin and pulse when its entry in the printers file sets them', async () => {
    await db
      .updateTable('printers')
      .set({ settings: JSON.stringify({ drawer: { pin: 5, onMs: 120, offMs: 240 } }) })
      .where('id', '=', printerId)
      .execute();
    try {
      await noSale();
      expect(await kicker().runOnce()).toBe(true);
      // ESC p 1 60 120: pin 5, 120 ms on, 240 ms off.
      expect(await arrived(1)).toEqual(['1b70013c78']);
    } finally {
      await db
        .updateTable('printers')
        .set({ settings: '{}' })
        .where('id', '=', printerId)
        .execute();
    }
  });

  it('a printer that refuses before anything is sent: the drawer stays shut, no second try', async () => {
    const open = await noSale();
    const seen: string[] = [];
    const refuse: PrintSender = () =>
      Promise.reject(new DeliveryError('before-write', 'PRINTER_OFFLINE'));
    expect(await kicker(refuse, (s) => seen.push(s)).runOnce()).toBe(true);
    expect(await row(open.drawerOpenId)).toMatchObject({
      status: 'FAILED',
      last_error: 'PRINTER_OFFLINE',
      sent_at: null,
    });
    expect(seen).toEqual(['FAILED']);
    // Even with the printer back a moment later, that press is over.
    expect(await kicker().runOnce()).toBe(false);
    expect(received).toEqual([]);
  });

  it('a connection that broke while sending is uncertain, and is never sent again', async () => {
    const open = await noSale();
    const seen: string[] = [];
    const broke: PrintSender = () => Promise.reject(new DeliveryError('after-write', 'TCP_CLOSED'));
    await kicker(broke, (s) => seen.push(s)).runOnce();
    expect(await row(open.drawerOpenId)).toMatchObject({
      status: 'UNKNOWN',
      last_error: 'TCP_CLOSED',
    });
    expect(seen).toEqual(['UNKNOWN']);
    expect(await kicker().runOnce()).toBe(false);
    // An error nobody classified is treated the same way: it may have reached the printer.
    const other = await noSale();
    await kicker(() => Promise.reject(new Error('boom'))).runOnce();
    expect(await row(other.drawerOpenId)).toMatchObject({
      status: 'UNKNOWN',
      last_error: 'UNCLASSIFIED_DELIVERY_FAILURE',
    });
    expect(received).toEqual([]);
  });

  it('a press the service could not get to in time never opens the drawer later', async () => {
    const open = await noSale();
    // The hardware service was down, or the printer line was busy, for longer than the window.
    clock.advance(DRAWER_OPEN_WINDOW_MS);
    expect(await kicker().runOnce()).toBe(false);
    expect(await row(open.drawerOpenId)).toMatchObject({ status: 'EXPIRED', attempts: 0 });
    expect(received).toEqual([]);
  });

  it('refuses a WINDOWS printer even if a claim reaches the kicker', async () => {
    const open = await noSale();
    const claimed = await register.claim(locationId, 'test-worker', clock.now(), 30_000);
    expect(claimed).not.toBeNull();
    const claim = vi.spyOn(register, 'claim').mockResolvedValueOnce({
      ...claimed!,
      printer: { ...claimed!.printer, transport: 'WINDOWS', queue_name: 'Queue' },
    });
    const send = vi.fn<PrintSender>().mockResolvedValue(undefined);
    const seen: string[] = [];
    try {
      expect(await kicker(send, (s) => seen.push(s)).runOnce()).toBe(true);
      expect(send).not.toHaveBeenCalled();
      expect(await row(open.drawerOpenId)).toMatchObject({
        status: 'FAILED',
        last_error: 'PRINTER_UNSUPPORTED',
        attempts: 1,
        sent_at: null,
      });
      expect(seen).toEqual(['FAILED']);
    } finally {
      claim.mockRestore();
    }
    expect(await kicker().runOnce()).toBe(false);
  });

  it('an unsupported profile fails before any bytes are sent', async () => {
    const open = await noSale();
    const claimed = await register.claim(locationId, 'test-worker', clock.now(), 30_000);
    expect(claimed).not.toBeNull();
    const claim = vi.spyOn(register, 'claim').mockResolvedValueOnce({
      ...claimed!,
      printer: {
        ...claimed!.printer,
        profile: 'unsupported' as NonNullable<typeof claimed>['printer']['profile'],
      },
    });
    const send = vi.fn<PrintSender>().mockResolvedValue(undefined);
    const seen: string[] = [];
    try {
      expect(await kicker(send, (s) => seen.push(s)).runOnce()).toBe(true);
      expect(send).not.toHaveBeenCalled();
      expect(await row(open.drawerOpenId)).toMatchObject({
        status: 'FAILED',
        last_error: 'UNSUPPORTED_PROFILE',
        attempts: 1,
        sent_at: null,
      });
      expect(seen).toEqual(['FAILED']);
    } finally {
      claim.mockRestore();
    }
    expect(await kicker().runOnce()).toBe(false);
  });

  it('passes the request deadline through to the sender', async () => {
    const open = await noSale();
    const send = vi.fn<PrintSender>().mockResolvedValue(undefined);
    await kicker(send).runOnce();
    const deadline = send.mock.calls[0]?.[3];
    expect(deadline?.atMs).toBe(new Date(open.requestedAt).getTime() + DRAWER_OPEN_WINDOW_MS);
    expect(deadline?.nowMs()).toBe(clock.nowMs());
  });

  it('sends no bytes when the drawer expires while TCP is connecting', async () => {
    const open = await noSale();
    const delayed: PrintSender = (printer, bytes, id, deadline) => {
      const sending = sendTcp(printer, bytes, id, deadline);
      // The connect event has not run yet; time elapses before the socket can write.
      clock.advance(DRAWER_OPEN_WINDOW_MS);
      return sending;
    };
    await kicker(delayed).runOnce();
    expect(await row(open.drawerOpenId)).toMatchObject({
      status: 'FAILED',
      last_error: 'NOT_SENT_IN_TIME',
      attempts: 1,
      sent_at: null,
    });
    expect(received.flatMap((b) => [...b])).toEqual([]);
    expect(await kicker().runOnce()).toBe(false);
  });

  it('a drawer request goes ahead of waiting tickets and never rides inside one', async () => {
    const jobs = new PrintJobStore(db);
    await jobs.enqueue({
      id: systemIdGen.next(),
      locationId,
      printerId,
      key: systemIdGen.next(),
      document: {
        version: 1,
        columns: 48,
        lines: [{ text: 'TEST TICKET', bold: true, invert: false, scale: 1, align: 'left' }],
        feedLines: 4,
        cut: 'partial',
      },
      now: clock.now(),
    });
    const open = await noSale();
    const spooler = new PrintSpooler({
      store: jobs,
      clock,
      locationId,
      workerId: 'test-worker',
      send: sendTcp,
    });
    // The service's loop: the drawer first, then the next ticket.
    const turn = () =>
      runHardwareTurn({
        drawer: () => kicker().runOnce(),
        tickets: () => spooler.runOnce(),
        onDrawerError: (error) => {
          throw error;
        },
      });
    expect(await turn()).toBe(true);
    expect((await row(open.drawerOpenId)).status).toBe('SENT');
    const all = await arrived(2);
    expect(all).toHaveLength(2);
    expect(all[0]).toBe('1b700019fa');
    expect(all[1]).toContain(Buffer.from('TEST TICKET').toString('hex'));
    expect(all[1]).not.toContain('1b70');
    expect(await turn()).toBe(false);
  });
});
