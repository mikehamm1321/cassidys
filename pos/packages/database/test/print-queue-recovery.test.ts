import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MenuDocumentSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { textPreview, validateDocument, type TicketDocument } from '@cassidys/printing';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { PrintJobStore, UNKNOWN_HOLD_MAX_MS } from '../src/production/print-jobs';
import { PrintManagerStore } from '../src/production/manager';
import { PrinterHealthStore } from '../src/production/health';

/** Audit 2026-11-19 (A3-05, A3-06, A3-08) and pinned reprint idempotency. */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: print queue recovery tests skipped');
describe.skipIf(!base)('print queue recovery', () => {
  let db: Db, store: PrintJobStore;
  const clock = fakeClock('2026-11-19T18:00:00Z');
  const loc = systemIdGen.next(),
    menu = systemIdGen.next(),
    station = systemIdGen.next(),
    orderId = systemIdGen.next();
  // Sorted so the test can give the HIGHER id the older work (A3-05b).
  const [low = '', high = ''] = [systemIdGen.next(), systemIdGen.next()].map(String).sort();
  const kitchen = low,
    backup = high;
  const actor = { deviceId: systemIdGen.next(), employeeId: null };
  const manager = () => new PrintManagerStore(db, clock, systemIdGen);
  const doc = (text = 'TEST TICKET'): TicketDocument => ({
    version: 1,
    columns: 48,
    lines: [{ text, bold: false, invert: false, scale: 1, align: 'left' }],
    feedLines: 4,
    cut: 'partial',
  });
  const enqueue = (printerId = kitchen, at = clock.now(), extra: { ticketId?: string } = {}) =>
    store.enqueue({
      id: systemIdGen.next(),
      locationId: loc,
      printerId,
      key: systemIdGen.next(),
      document: doc(),
      now: at,
      ...extra,
    });
  const row = (id: string) =>
    db.selectFrom('print_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const claim = (at = clock.now()) => store.claim(loc, 'worker', at, 60_000);
  const at = (ms: number) => new Date(clock.nowMs() + ms);
  let ticketId = '';

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_print_recovery'),
      max: 8,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'print-recovery',
        name: 'Test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: loc,
        kind: 'TERMINAL',
        name: 'Print recovery test',
        token_hash: null,
        last_seen_at: null,
        revoked_at: null,
        locked_until: null,
      })
      .execute();
    for (const id of [kitchen, backup])
      await db
        .insertInto('printers')
        .values({
          id,
          location_id: loc,
          name: id === kitchen ? 'Kitchen' : 'Backup',
          profile: 'escpos',
          transport: 'TCP',
          host: '127.0.0.1',
          queue_name: null,
          enabled: true,
        })
        .execute();
    await db
      .insertInto('menu_versions')
      .values({
        id: menu,
        location_id: loc,
        version: 1,
        document: JSON.stringify(MenuDocumentSchema.parse(placeholderMenuInput(loc))),
        checksum: 'test',
        published_by: null,
        notes: null,
      })
      .execute();
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: loc,
        name: 'Make',
        mode: 'PAPER',
        primary_printer_id: kitchen,
        backup_printer_id: backup,
        enabled: true,
        sort: 1,
      })
      .execute();
    // A bare order row: reroute only needs the ticket's station.
    await db
      .insertInto('orders')
      .values({
        id: orderId,
        location_id: loc,
        display_number: null,
        business_date: null,
        channel: 'POS',
        fulfillment_type: 'PICKUP',
        fulfillment_status: 'IN_PRODUCTION',
        payment_status: 'UNPAID',
        customer_id: null,
        scheduled_at: null,
        promised_at: null,
        revision: 1,
        menu_version_id: menu,
        subtotal_cents: 0,
        discount_cents: 0,
        fee_cents: 0,
        tax_cents: 0,
        total_cents: 0,
        created_device_id: actor.deviceId,
        created_employee_id: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await db
      .insertInto('order_revisions')
      .values({
        order_id: orderId,
        revision: 1,
        snapshot: '{}',
        device_id: actor.deviceId,
        employee_id: null,
        created_at: clock.now(),
      })
      .execute();
    ticketId = systemIdGen.next();
    await db
      .insertInto('production_tickets')
      .values({
        id: ticketId,
        location_id: loc,
        order_id: orderId,
        order_revision: 1,
        station_id: station,
        kind: 'ORIGINAL',
      })
      .execute();
    store = new PrintJobStore(db);
  });
  beforeEach(async () => {
    await db.deleteFrom('printer_health').execute();
    await db.updateTable('print_jobs').set({ reprint_of: null, reprint_reason: null }).execute();
    await db.deleteFrom('print_jobs').execute();
    await db.updateTable('printers').set({ columns: 48, enabled: true }).execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** Puts one job through a send that ended uncertain (bytes may have reached the printer). */
  const uncertain = async (when = clock.now()) => {
    const job = await store.claim(loc, 'worker', when, 60_000);
    expect(job).not.toBeNull();
    expect(await store.settle(job!, 'UNKNOWN', when, 'SOCKET_LOST')).toBe(true);
    return job!;
  };

  describe('A3-06: retried jobs get their full retries back', () => {
    it('a manager Retry resets attempts to 0', async () => {
      const id = await enqueue();
      await db
        .updateTable('print_jobs')
        .set({ status: 'FAILED', attempts: 5, last_error: 'ECONNREFUSED' })
        .where('id', '=', id)
        .execute();
      await manager().act({
        locationId: loc,
        targetId: id,
        key: 'retry-1',
        reason: 'Paper changed',
        actor,
        action: 'RETRY',
      });
      expect(await row(id)).toMatchObject({ status: 'QUEUED', attempts: 0, last_error: null });
    });
    it('a reroute to the backup resets attempts to 0', async () => {
      const id = await enqueue(kitchen, clock.now(), { ticketId });
      await db.updateTable('print_jobs').set({ attempts: 7 }).where('id', '=', id).execute();
      await store.rerouteToBackup({
        jobId: id,
        locationId: loc,
        key: 'reroute-attempts',
        reason: 'Kitchen printer jammed',
        actor,
        now: clock.now(),
        auditId: systemIdGen.next(),
      });
      expect(await row(id)).toMatchObject({ printer_id: backup, status: 'QUEUED', attempts: 0 });
    });
  });

  describe('A3-05a: an uncertain send holds that printer, not the next ticket into the stall', () => {
    it('holds 15 s, then 30, 60, 120 and no longer, while other printers keep printing', async () => {
      for (let i = 0; i < 6; i++) await enqueue(kitchen, at(i));
      const other = await enqueue(backup, at(10));
      let now = clock.nowMs() + 100;
      let job = await claim(new Date(now));
      for (const [i, hold] of [15_000, 30_000, 60_000, 120_000, 120_000].entries()) {
        expect(job?.printer_id).toBe(kitchen);
        expect(await store.settle(job!, 'UNKNOWN', new Date(now), 'SOCKET_LOST')).toBe(true);
        if (i === 0) {
          // The other printer is never held by this one's stall.
          const free = await claim(new Date(now));
          expect(free).toMatchObject({ id: other });
          await store.settle(free!, 'SENT', new Date(now));
        }
        expect(await claim(new Date(now + hold - 1))).toBeNull();
        job = await claim(new Date(now + hold));
        now += hold;
      }
      expect(job).not.toBeNull();
      expect(UNKNOWN_HOLD_MAX_MS).toBe(120_000);
    });
    it('a successful send resets the pause to its shortest', async () => {
      for (let i = 0; i < 4; i++) await enqueue(kitchen, at(i));
      await uncertain();
      expect(await claim(at(14_999))).toBeNull();
      const next = await claim(at(15_000));
      expect(await store.settle(next!, 'SENT', at(15_000))).toBe(true);
      await uncertain(at(16_000));
      expect(await claim(at(16_000 + 14_999))).toBeNull();
      expect(await claim(at(16_000 + 15_000))).not.toBeNull();
    });
    it('a READY health reading after the stall releases the hold at once', async () => {
      await enqueue(kitchen, at(0));
      const second = await enqueue(kitchen, at(1));
      await uncertain();
      expect(await claim(at(2_000))).toBeNull();
      // A reading from before the stall does not count.
      await db
        .insertInto('printer_health')
        .values({ printer_id: kitchen, location_id: loc, health: 'READY', checked_at: at(-1) })
        .execute();
      expect(await claim(at(2_000))).toBeNull();
      await new PrinterHealthStore(db, fakeClock(at(3_000)), systemIdGen).record(
        loc,
        kitchen,
        'READY',
        at(3_000),
      );
      expect(await claim(at(3_000))).toMatchObject({ id: second });
    });
    it('a non-ready reading does not release it', async () => {
      await enqueue(kitchen, at(0));
      await enqueue(kitchen, at(1));
      await uncertain();
      await new PrinterHealthStore(db, fakeClock(at(3_000)), systemIdGen).record(
        loc,
        kitchen,
        'PAPER_OUT',
        at(3_000),
      );
      expect(await claim(at(3_000))).toBeNull();
    });
    it.each(['CHECK', 'RETRY'] as const)(
      'a manager %s on that printer releases the hold at once',
      async (action) => {
        await enqueue(kitchen, at(0));
        const second = await enqueue(kitchen, at(1));
        const stalled = await uncertain();
        expect(await claim(at(1_000))).toBeNull();
        await manager().act({
          locationId: loc,
          targetId: action === 'CHECK' ? stalled.id : second,
          key: `release-${action}`,
          reason: 'Printer fixed',
          actor,
          action,
          ...(action === 'CHECK' ? { outcome: 'PRINTED' as const } : {}),
        });
        expect(await claim(at(1))).toMatchObject({ id: second });
      },
    );
    it('a reroute releases the backup it was sent to, never the stalled source', async () => {
      // The backup stalled first; the kitchen printer stalls next.
      await enqueue(backup, at(0));
      await enqueue(backup, at(1));
      await enqueue(kitchen, at(2));
      const moved = await enqueue(kitchen, at(3), { ticketId });
      await enqueue(kitchen, at(4));
      const first = await uncertain(); // the backup's job (oldest head)
      expect(first.printer_id).toBe(backup);
      const second = await uncertain(at(10));
      expect(second.printer_id).toBe(kitchen);
      await store.rerouteToBackup({
        jobId: moved,
        locationId: loc,
        key: 'reroute-hold',
        reason: 'Kitchen printer stalled',
        actor,
        now: at(20),
        auditId: systemIdGen.next(),
      });
      const next = await claim(at(30));
      expect(next?.printer_id).toBe(backup);
      await store.settle(next!, 'SENT', at(30));
      // The source stays held: its remaining ticket waits for the pause or a person.
      const after = await claim(at(40));
      expect(after?.printer_id).toBe(backup);
      await store.settle(after!, 'SENT', at(40));
      expect(await claim(at(50))).toBeNull();
    });
    it('an expired worker lease (no printer evidence) does not hold the printer', async () => {
      await enqueue(kitchen, at(0));
      const second = await enqueue(kitchen, at(1));
      await claim(at(0));
      // The same claim marks the stale lease UNKNOWN and moves on to the next ticket.
      expect(await claim(at(60_001))).toMatchObject({ id: second });
    });
  });

  it('A3-05b: the printer with the oldest waiting ticket goes first, not the lowest id', async () => {
    const older = await enqueue(high, at(0));
    const newer = await enqueue(low, at(1_000));
    expect(await claim(at(2_000))).toMatchObject({ id: older });
    expect(await claim(at(2_000))).toMatchObject({ id: newer });
  });

  describe('A3-08: reroute to narrower paper', () => {
    it('a 48-column driver slip with right-aligned amounts reroutes to 42 columns', async () => {
      const amount = (label: string, cents: string) => label.padEnd(48 - cents.length) + cents;
      const slip: TicketDocument = {
        version: 1,
        columns: 48,
        lines: [
          { text: 'DRIVER RECEIPT #142', bold: true, invert: false, scale: 2, align: 'left' },
          {
            text: amount('1x LG PEPPERONI', '$18.50'),
            bold: true,
            invert: false,
            scale: 1,
            align: 'left',
          },
          { text: '$18.50'.padStart(48), bold: false, invert: false, scale: 1, align: 'left' },
          {
            text: amount('  Special saving', '-$2.00'),
            bold: false,
            invert: false,
            scale: 1,
            align: 'left',
          },
          { text: amount('Total', '$123.45'), bold: true, invert: false, scale: 1, align: 'left' },
          { text: '    LEFT: MUSHROOM', bold: false, invert: false, scale: 1, align: 'left' },
        ],
        feedLines: 4,
        cut: 'partial',
      };
      validateDocument(slip);
      const id = await store.enqueue({
        id: systemIdGen.next(),
        locationId: loc,
        printerId: kitchen,
        key: 'narrow-slip',
        document: slip,
        now: clock.now(),
        ticketId,
      });
      await db.updateTable('printers').set({ columns: 42 }).where('id', '=', backup).execute();
      await store.rerouteToBackup({
        jobId: id,
        locationId: loc,
        key: 'reroute-narrow',
        reason: 'Kitchen printer down',
        actor,
        now: clock.now(),
        auditId: systemIdGen.next(),
      });
      const moved = (await row(id)).document as TicketDocument;
      expect(moved.columns).toBe(42);
      expect(() => {
        validateDocument(moved);
      }).not.toThrow();
      expect(moved.lines.every((l) => l.text.length * l.scale <= 42)).toBe(true);
      const text = moved.lines.map((l) => l.text);
      // Amounts stay right-aligned at the new edge, labels on the same row.
      expect(text).toContain('$18.50'.padStart(42));
      expect(text).toContain(amount('1x LG PEPPERONI', '$18.50').replace(/ {6}/, ''));
      expect(text.find((t) => t.startsWith('  Special saving'))).toMatch(
        /^ {2}Special saving +-\$2\.00$/,
      );
      expect(text.find((t) => t.startsWith('Total'))).toHaveLength(42);
      expect(text).toContain('    LEFT: MUSHROOM');
      expect(textPreview(moved)).toContain('$123.45');
    });
  });

  describe('pinned: reprint idempotency', () => {
    const sent = async () => {
      const id = await enqueue();
      await db
        .updateTable('print_jobs')
        .set({ status: 'SENT', sent_at: clock.now() })
        .where('id', '=', id)
        .execute();
      return id;
    };
    it('20 presses with one key make one reprint job', async () => {
      const original = await sent();
      const press = () =>
        manager().act({
          locationId: loc,
          targetId: original,
          key: 'one-press',
          reason: 'Grease on ticket',
          actor,
          action: 'REPRINT',
        });
      const results = await Promise.all(Array.from({ length: 20 }, press));
      expect(new Set(results.map((r) => r.jobId)).size).toBe(1);
      const copies = await db
        .selectFrom('print_jobs')
        .selectAll()
        .where('reprint_of', '=', original)
        .execute();
      expect(copies).toHaveLength(1);
      expect(copies[0]?.reprint_reason).toBe('Grease on ticket');
    });
    it('distinct keys make one job each, each with its own reason', async () => {
      const original = await sent();
      for (const n of [1, 2, 3])
        await manager().act({
          locationId: loc,
          targetId: original,
          key: `press-${String(n)}`,
          reason: `Reason ${String(n)}`,
          actor,
          action: 'REPRINT',
        });
      const copies = await db
        .selectFrom('print_jobs')
        .select('reprint_reason')
        .where('reprint_of', '=', original)
        .orderBy('reprint_reason')
        .execute();
      expect(copies.map((c) => c.reprint_reason)).toEqual(['Reason 1', 'Reason 2', 'Reason 3']);
    });
  });

  // Owner's printing checklist: an operator reprint says on the paper who asked and when.
  describe('reprint traceability: the BY line', () => {
    const maria = systemIdGen.next();
    const longName = systemIdGen.next();
    const employee = (id: string, name: string) =>
      db
        .insertInto('employees')
        .values({
          id,
          location_id: loc,
          display_name: name,
          role_id: 'MANAGER',
          pin_hash: 'x',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    beforeAll(async () => {
      await employee(maria, 'María G.');
      await employee(longName, 'Maximiliana Montgomery-Wolfe Jr.');
    });
    beforeEach(async () => {
      await db
        .updateTable('locations')
        .set({ timezone: 'America/Los_Angeles' })
        .where('id', '=', loc)
        .execute();
    });
    afterAll(async () => {
      await db.updateTable('locations').set({ timezone: 'UTC' }).where('id', '=', loc).execute();
    });
    /** A SENT job of `columns` width on the kitchen printer, set to the same width. */
    const sentAt = async (columns = 48) => {
      await db.updateTable('printers').set({ columns }).where('id', '=', kitchen).execute();
      const id = await store.enqueue({
        id: systemIdGen.next(),
        locationId: loc,
        printerId: kitchen,
        key: systemIdGen.next(),
        document: { ...doc(), columns },
        now: clock.now(),
      });
      await db
        .updateTable('print_jobs')
        .set({ status: 'SENT', sent_at: clock.now() })
        .where('id', '=', id)
        .execute();
      return id;
    };
    const reprint = (
      targetId: string,
      employeeId: string | null,
      key: string = systemIdGen.next(),
    ) =>
      manager().act({
        locationId: loc,
        targetId,
        key,
        reason: 'Grease on ticket',
        actor: { ...actor, employeeId },
        action: 'REPRINT',
      });
    const lines = async (jobId: string) => ((await row(jobId)).document as TicketDocument).lines;

    it('prints the name as stored (accents made plain) and the shop`s local time under the reason', async () => {
      const original = await sentAt();
      const { jobId } = await reprint(original, maria);
      // 2026-11-19T18:00Z is 10:00 AM in Los Angeles (PST).
      expect((await lines(jobId)).map((l) => l.text)).toEqual([
        '** REPRINT **',
        'REASON: Grease on ticket',
        'BY: Maria G. 11/19 10:00 AM',
        'TEST TICKET',
      ]);
      expect((await lines(jobId))[2]).toMatchObject({ bold: false, invert: false, scale: 1 });
    });

    it('an unknown or missing employee prints "staff" and the reprint still goes out', async () => {
      const original = await sentAt();
      const nobody = await reprint(original, null);
      expect((await lines(nobody.jobId))[2]?.text).toBe('BY: staff 11/19 10:00 AM');
      const gone = await reprint(original, systemIdGen.next());
      expect((await lines(gone.jobId))[2]?.text).toBe('BY: staff 11/19 10:00 AM');
      expect((await row(gone.jobId)).status).toBe('QUEUED');
    });

    it('the BY line wraps to the paper at 32, 42 and 48 columns', async () => {
      for (const columns of [32, 42, 48]) {
        const original = await sentAt(columns);
        const { jobId } = await reprint(original, longName);
        const printed = await lines(jobId);
        for (const line of printed) expect(line.text.length).toBeLessThanOrEqual(columns);
        const by = printed.slice(2, -1).map((l) => l.text);
        expect(by[0]?.startsWith('BY: ')).toBe(true);
        expect(by.join(' ')).toBe('BY: Maximiliana Montgomery-Wolfe Jr. 11/19 10:00 AM');
        validateDocument({ ...((await row(jobId)).document as TicketDocument) });
      }
    });

    it('unchanged: the reason line and the PRINT_REPRINT audit row', async () => {
      const original = await sentAt();
      const { jobId } = await reprint(original, maria, 'audit-press');
      expect((await lines(jobId))[1]?.text).toBe('REASON: Grease on ticket');
      expect(await row(jobId)).toMatchObject({
        reprint_of: original,
        reprint_reason: 'Grease on ticket',
        job_key: `manager/REPRINT/${original}/audit-press`,
      });
      const audits = await db
        .selectFrom('audit_logs')
        .selectAll()
        .where('location_id', '=', loc)
        .where('request_id', '=', 'audit-press')
        .execute();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: 'PRINT_REPRINT',
        actor_employee_id: maria,
        device_id: actor.deviceId,
        target_type: 'print_job',
        target_id: original,
        reason: 'Grease on ticket',
        details: { jobId },
      });
      expect(audits[0]?.occurred_at.toISOString()).toBe(clock.now().toISOString());
    });

    it('unchanged: a reprint after the printer`s width changed is refused', async () => {
      const original = await sentAt(48);
      await db.updateTable('printers').set({ columns: 42 }).where('id', '=', kitchen).execute();
      await expect(reprint(original, maria)).rejects.toMatchObject({ kind: 'CONFLICT' });
    });
  });
});
