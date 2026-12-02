import { createServer, type Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  MenuStore,
  OrderStore,
  PrintJobStore,
  ReceiptPrintStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { encodeTicket, type TicketDocument } from '@cassidys/printing';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { PrintSpooler, sendTcp } from '../src/index';

/**
 * A customer receipt goes through the same durable queue as a kitchen ticket: the spooler
 * sends its bytes to the fake TCP printer once, even when the press is repeated.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('receipt jobs on a fake TCP printer', () => {
  let db: Db, server: Server, menuId: string;
  let port = 0;
  const received: Buffer[] = [];
  const location = systemIdGen.next(),
    printerId = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const clock = fakeClock('2026-11-11T20:00:00Z');

  beforeAll(async () => {
    server = createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (b) => chunks.push(Buffer.from(b)));
      socket.on('end', () => received.push(Buffer.concat(chunks)));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fake port');
    port = address.port;
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_hardware_receipt'),
      max: 5,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'receipt-spool',
        name: "Cassidy's Pizza",
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: location,
        name: 'Counter',
        transport: 'TCP',
        profile: 'escpos',
        host: '127.0.0.1',
        port,
        queue_name: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Front',
        token_hash: 'x',
        drawer_printer_id: printerId,
      })
      .execute();
  });
  afterAll(async () => {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
    await db.destroy();
  });

  it('prints the receipt once for a repeated press', async () => {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const snapshot: Parameters<OrderStore['create']>[0]['snapshot'] = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: 7,
      businessDate: '2026-11-11',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 1250,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 1250,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    const receipts = new ReceiptPrintStore(db, clock, systemIdGen);
    const press = () =>
      receipts.request({ locationId: location, orderId: id, key: 'one-press', copy: false, actor });
    const first = await press();
    expect(await press()).toEqual(first);
    const worker = new PrintSpooler({
      store: new PrintJobStore(db),
      clock,
      locationId: location,
      workerId: 'receipt-worker',
      send: sendTcp,
    });
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    await expect.poll(() => received.length).toBe(1);
    const job = await db
      .selectFrom('print_jobs')
      .select(['status', 'document'])
      .where('id', '=', first.jobId)
      .executeTakeFirstOrThrow();
    expect(job.status).toBe('SENT');
    expect(received[0]).toEqual(
      Buffer.from(encodeTicket(job.document as TicketDocument, { profile: 'escpos' })),
    );
    expect(received[0]?.toString('latin1')).toContain('PICKUP #7');
  });
});
