import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { receiptTicket, textPreview, type TicketDocument } from '@cassidys/printing';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { TenderStore } from '../src/accounting/tender';
import { ReceiptPrintError, ReceiptPrintStore } from '../src/production/receipt-print';

/**
 * The customer receipt job: built on the hub from the order and `TenderStore.forReceipt`
 * at the time of the press, on the printer this terminal's drawer hangs on, once per key.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('receipt print jobs', () => {
  let db: Db, menuId: string, orders: OrderStore, tenders: TenderStore, store: ReceiptPrintStore;
  const location = systemIdGen.next();
  const printerId = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const clock = fakeClock('2026-11-11T20:00:00Z');
  const context = () => ({ actor, key: systemIdGen.next(), canRecord: true });
  let display = 0;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_receipt_print'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Cassidy''s Pizza','America/Los_Angeles','04:00','USD','{}')`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    orders = new OrderStore(db, clock, systemIdGen);
    tenders = new TenderStore(db, clock, systemIdGen);
    store = new ReceiptPrintStore(db, clock, systemIdGen);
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
        columns: 42,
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
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: location,
        display_name: 'Riley',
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
  afterAll(async () => {
    await db.destroy();
  });

  async function order(totalCents: number, at = location) {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id,
      locationId: at,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', note: 'Extra napkins' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: ++display,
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
    await orders.create({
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
  const press = (orderId: string, key: string, copy = false) =>
    store.request({ locationId: location, orderId, key, copy, actor });
  const job = (id: string) =>
    db.selectFrom('print_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  it('a split-paid order: the job is receiptTicket of the order with its payments', async () => {
    const orderId = await order(2599);
    await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 2599,
        tenderedCents: 2000,
      },
      context(),
    );
    await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1599, dueCents: 1599 },
      context(),
    );
    const result = await press(orderId, 'k1');
    expect(result.printerName).toBe('Counter');
    const row = await job(result.jobId);
    expect(row).toMatchObject({
      printer_id: printerId,
      job_key: `receipt/${orderId}/k1`,
      status: 'QUEUED',
      ticket_id: null,
      reprint_of: null,
    });
    const snapshot = await orders.get(orderId);
    const payments = await tenders.forReceipt(location, orderId);
    if (!snapshot || !payments) throw new Error('Missing fixture');
    expect(payments).toMatchObject({ paidCents: 2599, dueCents: 0 });
    expect(row.document).toEqual(
      receiptTicket(snapshot, {
        columns: 42,
        storeName: "Cassidy's Pizza",
        timeZone: 'America/Los_Angeles',
        payments,
      }),
    );
    const text = textPreview(row.document as TicketDocument);
    for (const words of ['PAYMENT: PAID', 'Cash', 'Tendered', 'Change', 'Credit', 'Paid'])
      expect(text).toContain(words);
    expect(text).not.toContain('Balance due');
  });

  it('the same key answers with its job even after the order changed; a new key prints again', async () => {
    const orderId = await order(2000);
    const first = await press(orderId, 'same');
    await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 500,
        dueCents: 2000,
        tenderedCents: 500,
      },
      context(),
    );
    expect(await press(orderId, 'same')).toEqual(first);
    const before = textPreview((await job(first.jobId)).document as TicketDocument);
    expect(before).toContain('Balance due');
    const later = await press(orderId, 'other');
    expect(later.jobId).not.toBe(first.jobId);
    const after = textPreview((await job(later.jobId)).document as TicketDocument);
    expect(after).toContain('$5.00');
    const count = await db
      .selectFrom('print_jobs')
      .select(db.fn.countAll<string>().as('n'))
      .where('job_key', 'like', `receipt/${orderId}/%`)
      .executeTakeFirstOrThrow();
    expect(Number(count.n)).toBe(2);
  });

  it('a copy carries the REPRINT banner and points at the latest receipt', async () => {
    const orderId = await order(1200);
    const lone = await press(orderId, 'copy-first', true);
    // No earlier receipt: the paper still says REPRINT; the row has nothing to point at.
    expect(await job(lone.jobId)).toMatchObject({ reprint_of: null, reprint_reason: null });
    clock.advance(1000);
    const copy = await press(orderId, 'copy-second', true);
    const row = await job(copy.jobId);
    expect(row).toMatchObject({ reprint_of: lone.jobId, reprint_reason: 'Customer copy' });
    expect(textPreview(row.document as TicketDocument)).toContain('** REPRINT **');
  });

  describe('reprint traceability: a customer copy', () => {
    // 2026-11-23T05:42Z is 9:42 PM on Nov 22 in Los Angeles (PST): the shop's date, not UTC's.
    const copyClock = fakeClock('2026-11-23T05:42:00Z');
    const copies = () => new ReceiptPrintStore(db, copyClock, systemIdGen);
    const audits = (orderId: string) =>
      db
        .selectFrom('audit_logs')
        .selectAll()
        .where('location_id', '=', location)
        .where('action', 'like', 'RECEIPT%')
        .where('target_id', '=', orderId)
        .execute();
    const text = async (jobId: string) =>
      textPreview((await job(jobId)).document as TicketDocument).split('\n');

    it('the first receipt has no BY line and writes no audit row; a copy says who and when and writes one', async () => {
      const orderId = await order(1500);
      const first = await copies().request({
        locationId: location,
        orderId,
        key: 'trace-first',
        copy: false,
        actor,
      });
      expect((await text(first.jobId)).some((l) => l.startsWith('BY:'))).toBe(false);
      expect(await audits(orderId)).toHaveLength(0);
      const copy = await copies().request({
        locationId: location,
        orderId,
        key: 'trace-copy',
        copy: true,
        actor,
      });
      const lines = await text(copy.jobId);
      const reason = lines.indexOf('REASON: Customer copy');
      expect(lines[reason - 1]).toBe('** REPRINT **');
      expect(lines[reason + 1]).toBe('BY: Riley 11/22 9:42 PM');
      const rows = await audits(orderId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'RECEIPT_REPRINT',
        actor_employee_id: actor.employeeId,
        device_id: actor.deviceId,
        target_type: 'order',
        target_id: orderId,
        reason: 'Customer copy',
        details: { orderId, jobId: copy.jobId, reprintOf: first.jobId },
        request_id: 'trace-copy',
      });
      expect(rows[0]?.occurred_at.toISOString()).toBe('2026-11-23T05:42:00.000Z');
      // The same press again answers with its job and writes nothing more.
      expect(
        await copies().request({
          locationId: location,
          orderId,
          key: 'trace-copy',
          copy: true,
          actor,
        }),
      ).toEqual(copy);
      expect(await audits(orderId)).toHaveLength(1);
      // Unchanged: the job row of a copy.
      expect(await job(copy.jobId)).toMatchObject({
        job_key: `receipt/${orderId}/trace-copy`,
        status: 'QUEUED',
        reprint_of: first.jobId,
        reprint_reason: 'Customer copy',
        requested_by_employee_id: actor.employeeId,
        requested_by_device_id: actor.deviceId,
      });
    });

    it('an employee who cannot be found prints "staff"; the copy is still made', async () => {
      const orderId = await order(900);
      const stranger = { ...actor, employeeId: systemIdGen.next() };
      const copy = await copies().request({
        locationId: location,
        orderId,
        key: 'trace-stranger',
        copy: true,
        actor: stranger,
      });
      expect(await text(copy.jobId)).toContain('BY: staff 11/22 9:42 PM');
      expect(await audits(orderId)).toMatchObject([
        { action: 'RECEIPT_REPRINT', actor_employee_id: stranger.employeeId },
      ]);
    });

    it('the BY line wraps to the paper at 32, 42 and 48 columns', async () => {
      const long = systemIdGen.next();
      await db
        .insertInto('employees')
        .values({
          id: long,
          location_id: location,
          display_name: 'Maximiliana Montgomery-Wolfe Jr.',
          role_id: 'CASHIER',
          pin_hash: 'x',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      try {
        for (const columns of [32, 42, 48]) {
          await db.updateTable('printers').set({ columns }).where('id', '=', printerId).execute();
          const copy = await copies().request({
            locationId: location,
            orderId: await order(700),
            key: `trace-wide-${String(columns)}`,
            copy: true,
            actor: { ...actor, employeeId: long },
          });
          const lines = await text(copy.jobId);
          for (const line of lines) expect(line.length).toBeLessThanOrEqual(columns);
          const start = lines.indexOf('REASON: Customer copy') + 1;
          const by = lines.slice(
            start,
            lines.findIndex((l) => l.startsWith('PICKUP #')),
          );
          expect(by.join(' ')).toBe('BY: Maximiliana Montgomery-Wolfe Jr. 11/22 9:42 PM');
        }
      } finally {
        await db.updateTable('printers').set({ columns: 42 }).where('id', '=', printerId).execute();
      }
    });
  });

  it('refuses a disabled or missing receipt printer and an unknown order', async () => {
    const orderId = await order(1000);
    await expect(
      store.request({
        locationId: location,
        orderId,
        key: 'x',
        copy: false,
        actor: { ...actor, deviceId: systemIdGen.next() },
      }),
    ).rejects.toMatchObject({ kind: 'NO_PRINTER' });
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printerId).execute();
    await expect(press(orderId, 'off')).rejects.toBeInstanceOf(ReceiptPrintError);
    await db.updateTable('printers').set({ enabled: true }).where('id', '=', printerId).execute();
    await expect(press(systemIdGen.next(), 'none')).rejects.toMatchObject({ kind: 'NOT_FOUND' });
  });

  it('prints on the printer this terminal`s drawer hangs on, never another of the shop`s', async () => {
    const backId = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: backId,
        location_id: location,
        name: 'Back counter',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.2',
        queue_name: null,
        columns: 42,
        enabled: true,
      })
      .execute();
    const drawerOn = (id: string) =>
      db
        .updateTable('devices')
        .set({ drawer_printer_id: id })
        .where('id', '=', actor.deviceId)
        .execute();
    try {
      // Either printer may be the first row the database hands back: each is asked for once.
      await drawerOn(backId);
      const back = await press(await order(800), 'drawer-back');
      expect(back.printerName).toBe('Back counter');
      expect(await job(back.jobId)).toMatchObject({ printer_id: backId });
      await drawerOn(printerId);
      const front = await press(await order(800), 'drawer-front');
      expect(front.printerName).toBe('Counter');
      expect(await job(front.jobId)).toMatchObject({ printer_id: printerId });
    } finally {
      await drawerOn(printerId);
      await db.deleteFrom('print_jobs').where('printer_id', '=', backId).execute();
      await db.deleteFrom('printers').where('id', '=', backId).execute();
    }
  });

  it('another shop`s order is not found here and prints nothing', async () => {
    const other = systemIdGen.next();
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${other},${other},'Elsewhere Pizza','America/Los_Angeles','04:00','USD','{}')`.execute(
      db,
    );
    const theirs = await order(1500, other);
    await expect(press(theirs, 'theirs')).rejects.toMatchObject({ kind: 'NOT_FOUND' });
    const jobs = await db
      .selectFrom('print_jobs')
      .select('id')
      .where('job_key', 'like', `receipt/${theirs}/%`)
      .execute();
    expect(jobs).toHaveLength(0);
  });
});
