import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ReceiptPrintResultSchema, type OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  hashPin,
  MenuStore,
  OrderStore,
  ReceiptPrintStore,
  resetAndMigrate,
  StaffStore,
  TenderStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

/**
 * The customer receipt as a print job: POST /v1/orders/:id/receipt puts one job on this
 * terminal's receipt printer (the printer its cash drawer hangs on), built on the hub from
 * the order and its recorded payments.
 */
const base = testDatabaseBaseUrl();
/** The printed lines of a job's ticket document, padding kept. */
const lines = (document: unknown): string[] =>
  (document as { lines: { text: string }[] }).lines.map((l) => l.text);

describe.skipIf(!base)('customer receipt print job', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, menuId: string;
  let cookHeaders: Record<string, string>;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();
  const printerId = systemIdGen.next();
  let display = 0;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_receipt_print'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'receipt_print',
        name: "Cassidy's Pizza",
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
        location_id: location,
        name: 'Counter',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        queue_name: null,
        enabled: true,
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
    app = buildApp({
      // Off here, said so (note 13 made `on` the default): these tests count the jobs that
      // Receipt makes; the auto-print test below builds its own app with it on.
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'receipt_print',
        RECEIPT_AUTO_PRINT: 'off',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    const cookId = systemIdGen.next();
    await new StaffStore(db).createEmployee({
      id: cookId,
      locationId: location,
      displayName: 'Cook',
      roleId: 'COOK',
      pinHash: await hashPin('4444'),
      now: clock.now(),
    });
    const { token } = await loginWithPin(app, staff.deviceToken, '4444', cookId);
    cookHeaders = staffHeaders(token, staff.deviceToken);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  async function order(
    totalCents: number,
    fulfillmentStatus: OrderSnapshot['fulfillmentStatus'] = 'ACCEPTED',
  ) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const actor = { employeeId: staff.cashier.employeeId, deviceId: staff.deviceId };
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus,
      paymentStatus: 'UNPAID',
      displayNumber: fulfillmentStatus === 'DRAFT' ? null : ++display,
      businessDate: '2026-11-10',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: fulfillmentStatus === 'DRAFT' ? null : now,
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
        subtotalCents: totalCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents,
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
    return id;
  }
  const receipt = (
    orderId: string,
    body: object = {},
    key = systemIdGen.next(),
    headers = staff.cashier.headers,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/orders/${orderId}/receipt`,
      payload: body,
      headers: { ...headers, 'idempotency-key': key },
    });
  const tender = async (body: object) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tenders',
      payload: body,
      headers: { ...staff.cashier.headers, 'idempotency-key': systemIdGen.next() },
    });
    expect(res.statusCode).toBe(201);
  };
  const jobsOf = (orderId: string) =>
    db
      .selectFrom('print_jobs')
      .selectAll()
      .where('job_key', 'like', `receipt/${orderId}/%`)
      .orderBy('created_at')
      .execute();
  const setReceiptPrinter = (id: string | null) =>
    db
      .updateTable('devices')
      .set({ drawer_printer_id: id })
      .where('id', '=', staff.deviceId)
      .execute();

  it('says so in plain words when this terminal has no receipt printer', async () => {
    const orderId = await order(1000);
    await setReceiptPrinter(null);
    const res = await receipt(orderId);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: {
        code: 'RECEIPT_NO_PRINTER',
        message: 'No receipt printer is set up for this terminal. A manager sets it in Printers.',
      },
    });
    expect(await jobsOf(orderId)).toHaveLength(0);
    await setReceiptPrinter(printerId);
  });

  it('needs the right to take payment', async () => {
    const orderId = await order(1000);
    expect(
      (await app.inject({ method: 'POST', url: `/v1/orders/${orderId}/receipt` })).statusCode,
    ).toBe(401);
    expect((await receipt(orderId, {}, undefined, cookHeaders)).statusCode).toBe(403);
    expect(await jobsOf(orderId)).toHaveLength(0);
  });

  it('refuses a draft and a cancelled order in plain words', async () => {
    const draft = await order(1000, 'DRAFT');
    const res = await receipt(draft);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: {
        code: 'RECEIPT_NOT_PRINTABLE',
        message: 'This order has not been sent yet, so there is no receipt to print.',
      },
    });
    const cancelled = await order(1000, 'CANCELLED');
    const again = await receipt(cancelled);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      error: { message: 'This order was cancelled, so there is no receipt to print.' },
    });
    expect([...(await jobsOf(draft)), ...(await jobsOf(cancelled))]).toHaveLength(0);
    expect((await receipt(systemIdGen.next())).statusCode).toBe(404);
  });

  it('a split-paid order: one job whose content is the receipt of the order with its payments', async () => {
    const orderId = await order(2599);
    await tender({
      orderId,
      expectedRevision: 1,
      tender: 'CASH',
      amountCents: 1000,
      dueCents: 2599,
      tenderedCents: 2000,
    });
    await tender({
      orderId,
      expectedRevision: 2,
      tender: 'CREDIT',
      amountCents: 1599,
      dueCents: 1599,
    });
    const res = await receipt(orderId);
    expect(res.statusCode).toBe(201);
    const { jobId, printerName } = ReceiptPrintResultSchema.parse(res.json());
    expect(printerName).toBe('Counter');
    const [job, ...others] = await jobsOf(orderId);
    expect(others).toHaveLength(0);
    expect(job).toMatchObject({
      id: jobId,
      printer_id: printerId,
      status: 'QUEUED',
      reprint_of: null,
      requested_by_device_id: staff.deviceId,
      requested_by_employee_id: staff.cashier.employeeId,
    });
    // Byte-for-byte equality with `receiptTicket` is in packages/database/test/receipt-print
    // (this package does not depend on @cassidys/printing); here, the hub's own amounts.
    const payments = await new TenderStore(db, clock, systemIdGen).forReceipt(location, orderId);
    expect(payments).toMatchObject({ paidCents: 2599, dueCents: 0 });
    const text = lines(job?.document);
    expect(text[0]?.trim()).toBe("Cassidy's Pizza");
    const row = (label: string, amount: string) =>
      text.find((l) => l.trimStart().startsWith(label) && l.endsWith(amount));
    expect(row('TOTAL', '$25.99')).toBeDefined();
    expect(text).toContain('PAYMENT: PAID');
    expect(row('Cash', '$10.00')).toBeDefined();
    expect(row('Tendered', '$20.00')).toBeDefined();
    expect(row('Change', '$10.00')).toBeDefined();
    expect(row('Credit', '$15.99')).toBeDefined();
    expect(row('Paid', '$25.99')).toBeDefined();
    expect(text.join('\n')).not.toContain('REPRINT');
    expect(text.join('\n')).not.toContain('Balance due');
  });

  it('a repeated press prints once; a deliberate copy says REPRINT and points at the first', async () => {
    const orderId = await order(1500);
    const key = systemIdGen.next();
    const first = await receipt(orderId, {}, key);
    const second = await receipt(orderId, {}, key);
    expect(first.statusCode).toBe(201);
    expect(second.json()).toEqual(first.json());
    // The job key holds too when the request layer is passed by (a store call with the same key).
    const store = new ReceiptPrintStore(db, clock, systemIdGen);
    const direct = await store.request({
      locationId: location,
      orderId,
      key: `${staff.deviceId}:${key}`,
      copy: false,
      actor: { deviceId: staff.deviceId, employeeId: staff.cashier.employeeId },
    });
    const firstId = ReceiptPrintResultSchema.parse(first.json()).jobId;
    expect(direct.jobId).toBe(firstId);
    expect(await jobsOf(orderId)).toHaveLength(1);

    clock.advance(1000);
    const copy = await receipt(orderId, { copy: true });
    expect(copy.statusCode).toBe(201);
    const jobs = await jobsOf(orderId);
    expect(jobs).toHaveLength(2);
    const reprint = jobs[1];
    expect(reprint).toMatchObject({ reprint_of: firstId, reprint_reason: 'Customer copy' });
    const text = lines(reprint?.document);
    expect(text).toContain('** REPRINT **');
    expect(text).toContain('REASON: Customer copy');
  });

  it('refuses a body it does not know', async () => {
    const orderId = await order(1000);
    expect((await receipt(orderId, { copy: 'yes' })).statusCode).toBe(400);
    expect((await receipt(orderId, { totalCents: 1 })).statusCode).toBe(400);
  });
  it('auto-print: the payment that settles the order prints one receipt, and can never fail the payment', async () => {
    // Off (this app is built with it off): a paid order prints nothing by itself.
    const quiet = await order(1000);
    await tender({
      orderId: quiet,
      expectedRevision: 1,
      tender: 'CREDIT',
      amountCents: 1000,
      dueCents: 1000,
    });
    expect(await jobsOf(quiet)).toHaveLength(0);

    const auto = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'receipt_print',
        RECEIPT_AUTO_PRINT: 'on',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await auto.ready();
    try {
      const pay = (body: object, key = systemIdGen.next()) =>
        auto.inject({
          method: 'POST',
          url: '/v1/tenders',
          payload: body,
          headers: { ...staff.cashier.headers, 'idempotency-key': key },
        });
      // A part payment prints nothing; the one that settles prints once, also when repeated.
      const split = await order(2599);
      const part = await pay({
        orderId: split,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 2599,
        tenderedCents: 1000,
      });
      expect(part.statusCode).toBe(201);
      expect(await jobsOf(split)).toHaveLength(0);
      const key = systemIdGen.next();
      const rest = {
        orderId: split,
        expectedRevision: 2,
        tender: 'CREDIT',
        amountCents: 1599,
        dueCents: 1599,
      };
      expect((await pay(rest, key)).statusCode).toBe(201);
      expect((await pay(rest, key)).statusCode).toBe(201);
      const jobs = await jobsOf(split);
      expect(jobs).toHaveLength(1);
      // Note 13: one automatic receipt per order (its key is the order's), never two.
      expect(jobs[0]?.job_key).toBe(`receipt/${split}/auto`);

      // The settling payment undone (a manager) and made again: still one receipt by itself.
      const listed = await auto.inject({
        method: 'GET',
        url: `/v1/orders/${split}/tenders`,
        headers: staff.cashier.headers,
      });
      const last = listed
        .json<{ payments: { paymentId: string; amountCents: number }[] }>()
        .payments.find((p) => p.amountCents === 1599);
      const undone = await auto.inject({
        method: 'POST',
        url: '/v1/tenders/undo',
        payload: {
          paymentId: last?.paymentId,
          orderId: split,
          expectedRevision: 3,
          reason: 'WRONG_BUTTON',
        },
        headers: { ...staff.manager.headers, 'idempotency-key': systemIdGen.next() },
      });
      expect(undone.statusCode).toBe(201);
      expect(
        (await pay({ ...rest, expectedRevision: 4, tender: 'CASH', tenderedCents: 1599 }))
          .statusCode,
      ).toBe(201);
      expect(await jobsOf(split)).toHaveLength(1);

      // Note 12: Complete ticket with the payment prints the receipt, once.
      const ticket = await order(1250, 'READY');
      const completeKey = systemIdGen.next();
      const completeTicket = () =>
        auto.inject({
          method: 'POST',
          url: '/v1/tenders/complete-ticket',
          payload: {
            orderId: ticket,
            expectedRevision: 1,
            payment: { tender: 'CASH', amountCents: 1250, tenderedCents: 2000 },
          },
          headers: { ...staff.cashier.headers, 'idempotency-key': completeKey },
        });
      expect((await completeTicket()).statusCode).toBe(201);
      expect((await completeTicket()).statusCode).toBe(201);
      expect((await jobsOf(ticket)).map((j) => j.job_key)).toEqual([`receipt/${ticket}/auto`]);

      // No receipt printer on this terminal: the payment is still recorded, nothing printed.
      await setReceiptPrinter(null);
      const bare = await order(700);
      const paid = await pay({
        orderId: bare,
        expectedRevision: 1,
        tender: 'CREDIT',
        amountCents: 700,
        dueCents: 700,
      });
      expect(paid.statusCode).toBe(201);
      expect(paid.json<{ remainingCents: number }>().remainingCents).toBe(0);
      expect(await jobsOf(bare)).toHaveLength(0);
    } finally {
      await auto.close();
    }
  });
});
