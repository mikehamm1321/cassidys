import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen, type Geocoder } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M10-T05c, end to end as on the shop's hub: the hub (this app) and the hardware service (a
 * separate process, started here as it runs in the shop) share one database, and the kitchen
 * printer is a TCP socket. The internet is down (every outbound call fails), the printer is
 * unplugged when the cashier sends an order, and is plugged back in later. The order is
 * taken and sent anyway, every terminal is told the printer is retrying, and the ticket
 * prints exactly once when the printer is back, including after the service restarts.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: kitchen printer fault test skipped');

describe.skipIf(!base)('kitchen printer pulled during service, internet down', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, url: string;
  let printer: Server | undefined;
  let port = 0;
  const received: Buffer[] = [];
  const services: ChildProcess[] = [];
  const loc = systemIdGen.next(),
    printerId = systemIdGen.next(),
    station = systemIdGen.next();
  const outbound = { geocoder: 0, payments: 0 };

  const plugIn = async () => {
    const server = createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (b) => chunks.push(Buffer.from(b)));
      socket.on('end', () => received.push(Buffer.concat(chunks)));
      socket.on('error', () => undefined);
    });
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(port, '127.0.0.1', () => {
        done();
      });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no printer port');
    port = address.port;
    printer = server;
  };
  const unplug = async () => {
    const server = printer;
    printer = undefined;
    if (server?.listening)
      await new Promise<void>((done) => {
        server.close(() => {
          done();
        });
      });
  };

  /** The hardware service, as `pnpm --filter @cassidys/service-hardware start` runs it. */
  const startHardware = () => {
    const dir = resolve(__dirname, '../../../services/hardware');
    const child = spawn(
      process.execPath,
      [resolve(dir, 'node_modules/tsx/dist/cli.mjs'), 'src/main.ts'],
      {
        cwd: dir,
        env: { ...process.env, DATABASE_URL: url, LOCATION_ID: 'printer_fault', NODE_ENV: 'test' },
        stdio: 'ignore',
      },
    );
    services.push(child);
    return child;
  };
  const stop = async (child: ChildProcess) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((done) => {
      child.once('exit', () => {
        done();
      });
    });
    child.kill();
    await exited;
  };

  const job = async (orderId: string) =>
    db
      .selectFrom('print_jobs as j')
      .innerJoin('production_tickets as t', 't.id', 'j.ticket_id')
      .select(['j.status', 'j.attempts'])
      .where('t.order_id', '=', orderId)
      .execute();
  const health = async () =>
    (
      await app.inject({
        method: 'GET',
        url: '/v1/printing/health',
        headers: staff.cashier.headers,
      })
    ).json<{ state: string; message: string }>();
  const until = async (check: () => Promise<boolean>, label: string, ms = 20_000) => {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > ms) throw new Error(`timed out: ${label}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_api_printer_fault');
    db = createDb({ connectionString: url, max: 5 });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'printer_fault',
        name: 'Printer fault test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = placeholderMenuInput(loc);
    menu.hours = {};
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(loc, menu, { updatedBy: null });
    await menus.publish(loc);
    // Learn a free port for the printer, then leave it unplugged.
    await plugIn();
    await unplug();
    await db
      .insertInto('printers')
      .values({
        id: printerId,
        location_id: loc,
        name: 'Kitchen',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        port,
        queue_name: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: loc,
        name: 'Make',
        mode: 'PAPER',
        primary_printer_id: printerId,
        backup_printer_id: null,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        station_id: station,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    // No internet: every outbound call the hub could make fails, and is counted.
    const offlineGeocoder: Geocoder = {
      name: 'offline',
      storage: 'TEMPORARY',
      freshForSeconds: 60,
      locate: () => {
        outbound.geocoder += 1;
        return Promise.reject(new Error('getaddrinfo ENOTFOUND'));
      },
    };
    const offline = () => {
      outbound.payments += 1;
      return Promise.reject(new Error('getaddrinfo ENOTFOUND api.stripe.com'));
    };
    const offlinePayments: PaymentOperationTransport = {
      execute: offline,
      observeIntent: offline,
      observeReader: offline,
    };
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'printer_fault' }),
      db,
      outbox: { enabled: false },
      geocoder: offlineGeocoder,
      payments: { transport: () => offlinePayments, recovery: { enabled: false } },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc);
  });
  afterAll(async () => {
    for (const child of services) await stop(child);
    await unplug();
    await app.close();
    await db.destroy();
  });

  const headers = (key: string) => ({ ...staff.cashier.headers, 'idempotency-key': key });
  /** Ring up a large cheese pizza, submit it and send it to the kitchen. */
  const sendOrder = async (key: string) => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/orders',
      headers: headers(`${key}-create`),
      payload: {
        channel: 'COUNTER',
        customer: await defaultCustomer(db, loc, staff),
        fulfillment: { type: 'PICKUP' },
        cart: {
          lines: [
            {
              lineId: 'pizza',
              itemId: 'pizza_cheese',
              variantId: 'large',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const order = created.json<OrderSnapshot>();
    const submitted = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/submit`,
      headers: headers(`${key}-submit`),
      payload: { expectedRevision: 1 },
    });
    expect(submitted.statusCode).toBe(200);
    const fired = await app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/fulfillment`,
      headers: headers(`${key}-fire`),
      payload: { expectedRevision: 2, action: 'FIRE' },
    });
    expect(fired.statusCode).toBe(200);
    expect(fired.json<OrderSnapshot>().fulfillmentStatus).toBe('IN_PRODUCTION');
    return { id: order.id, displayNumber: submitted.json<OrderSnapshot>().displayNumber };
  };

  it('takes and sends the order, says the printer is retrying, and prints once when it is back', async () => {
    const hardware = startHardware();
    const order = await sendOrder('pf');

    // The printer refuses the connection: nothing is written, the job waits and retries,
    // and every terminal's printer light says so. The service counts an attempt when it
    // claims the job (SENDING), so wait for the second attempt to have failed and settled,
    // and check what was seen at that moment, not a later read the service may have moved
    // on from (backlog 17: read as SENDING under load).
    let waiting!: {
      jobs: Awaited<ReturnType<typeof job>>;
      light: Awaited<ReturnType<typeof health>>;
    };
    await until(async () => {
      waiting = { jobs: await job(order.id), light: await health() };
      return waiting.jobs[0]?.attempts === 2 && waiting.jobs[0].status !== 'SENDING';
    }, 'two failed attempts');
    expect(waiting.jobs).toEqual([{ status: 'QUEUED', attempts: 2 }]);
    expect(waiting.light.state).toBe('degraded');
    expect(waiting.light.message).toMatch(/retrying; check printer and paper/);
    expect(received).toHaveLength(0);

    // Plugged back in (within the two seconds the service waits before its third attempt):
    // the next retry prints the ticket, once.
    await plugIn();
    await until(async () => (await job(order.id))[0]?.status === 'SENT', 'ticket sent');
    await until(() => Promise.resolve(received.length === 1), 'bytes at the printer');
    expect(received[0]?.toString('latin1')).toContain(String(order.displayNumber));

    // The service restarts (a hub reboot): the ticket is not printed again. The next order's
    // ticket printing shows the restarted service is running its queue (in order, oldest
    // first), so the first ticket had its chance to be printed twice and was not.
    await stop(hardware);
    startHardware();
    const next = await sendOrder('pf-next');
    await until(
      async () => received.length >= 2 && (await job(next.id))[0]?.status === 'SENT',
      'next ticket sent and at the printer',
    );
    expect(await job(next.id)).toEqual([{ status: 'SENT', attempts: 1 }]);
    expect(received).toHaveLength(2);
    expect(received[1]?.toString('latin1')).toContain(String(next.displayNumber));
    expect(await job(order.id)).toEqual([{ status: 'SENT', attempts: 3 }]);

    // Nothing on the way from Send to the kitchen needed the internet.
    expect(outbound).toEqual({ geocoder: 0, payments: 0 });
  }, 60_000);
});
