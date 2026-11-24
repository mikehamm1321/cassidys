import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { PrintManagerSnapshot } from '@cassidys/contracts';
import { createDb, resetAndMigrate, PrinterHealthStore, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: print manager tests skipped');
describe.skipIf(!base)('print manager against PostgreSQL', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const locationId = systemIdGen.next(),
    printerId = systemIdGen.next(),
    foreignPrinter = systemIdGen.next();
  let counter = 0;
  const post = (
    url: string,
    reason = 'Printer repaired',
    key = `print-${++counter}`,
    headers?: Record<string, string>,
  ) =>
    app.inject({
      method: 'POST',
      url,
      payload: { reason },
      headers: { ...(headers ?? staff.manager.headers), 'idempotency-key': key },
    });
  const testPrint = () => post(`/v1/printing/printers/${printerId}/test`);
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_printing'),
      max: 5,
    });
    await resetAndMigrate(db);
    const otherLocation = systemIdGen.next();
    for (const id of [locationId, otherLocation])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id === locationId ? 'printing_api' : 'other_printing',
          name: 'Test',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    for (const [id, loc] of [
      [printerId, locationId],
      [foreignPrinter, otherLocation],
    ] as const)
      await db
        .insertInto('printers')
        .values({
          id,
          location_id: loc,
          name: 'Fake printer',
          profile: 'escpos',
          transport: 'TCP',
          host: '127.0.0.1',
          queue_name: null,
          enabled: true,
        })
        .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'printing_api' }),
      db,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });
  it('requires manager permission and hides foreign printers', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/printing' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/v1/printing', headers: staff.cashier.headers }))
        .statusCode,
    ).toBe(403);
    const result = await app.inject({
      method: 'GET',
      url: '/v1/printing',
      headers: staff.manager.headers,
    });
    expect(result.statusCode).toBe(200);
    expect(result.json<PrintManagerSnapshot>().printers.map((p: { id: string }) => p.id)).toEqual([
      printerId,
    ]);
    expect(result.json<PrintManagerSnapshot>().printers[0]?.health).toBe('UNOBSERVED');
    expect((await post(`/v1/printing/printers/${foreignPrinter}/test`)).statusCode).toBe(404);
    expect(
      (await post(`/v1/printing/printers/${printerId}/test`, 'x', undefined, staff.cashier.headers))
        .statusCode,
    ).toBe(403);
  });
  it('lets signed-in cashiers see printer faults without exposing addresses or management access', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/printing/health' })).statusCode).toBe(401);
    await new PrinterHealthStore(db, app.clock, systemIdGen).record(
      locationId,
      printerId,
      'PAPER_OUT',
      app.clock.now(),
    );
    const reply = await app.inject({
      method: 'GET',
      url: '/v1/printing/health',
      headers: staff.cashier.headers,
    });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toMatchObject({
      state: 'down',
      message: 'Fake printer: Out of paper or cover open',
    });
    expect(reply.body).not.toContain('127.0.0.1');
    expect(reply.body).not.toContain(foreignPrinter);
    const manager = await app.inject({
      method: 'GET',
      url: '/v1/printing',
      headers: staff.owner.headers,
    });
    expect(manager.json<PrintManagerSnapshot>().printers[0]?.health).toBe('PAPER_OUT');
  });
  it('requires a key and nonblank reason', async () => {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/v1/printing/printers/${printerId}/test`,
          headers: staff.owner.headers,
          payload: { reason: 'Test' },
        })
      ).statusCode,
    ).toBe(400);
    expect((await post(`/v1/printing/printers/${printerId}/test`, ' ')).statusCode).toBe(422);
  });
  it('queues and audits one test job; survives expiry of the HTTP idempotency record', async () => {
    const url = `/v1/printing/printers/${printerId}/test`;
    const first = await post(url, 'Setup check', 'durable-test');
    expect(first.statusCode).toBe(200);
    const id = first.json<{ jobId: string }>().jobId;
    expect((await post(url, 'Setup check', 'durable-test')).json()).toEqual({ jobId: id });
    await db.deleteFrom('idempotency_keys').execute();
    expect((await post(url, 'Setup check', 'durable-test')).json()).toEqual({ jobId: id });
    const jobs = await db.selectFrom('print_jobs').selectAll().where('id', '=', id).execute();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe('QUEUED');
    expect(JSON.stringify(jobs[0]!.document)).toContain('TEST PRINT');
    const audits = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'PRINT_TEST')
      .where('target_id', '=', printerId)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_employee_id: staff.manager.employeeId,
      device_id: staff.deviceId,
      reason: 'Setup check',
    });
    expect((await post(url, 'Changed reason', 'durable-test')).statusCode).toBe(422);
  });
  it('retries only known-unsent failures and records a reason', async () => {
    const id = (await testPrint()).json<{ jobId: string }>().jobId;
    await db
      .updateTable('print_jobs')
      .set({ status: 'FAILED', attempts: 5, last_error: 'ECONNREFUSED' })
      .where('id', '=', id)
      .execute();
    const response = await post(`/v1/printing/jobs/${id}/retry`);
    expect(response.statusCode).toBe(200);
    const row = await db
      .selectFrom('print_jobs')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    // A manager's Retry starts the count again (audit 2026-11-19, A3-06). It used to keep
    // the five tries already spent, so the retried ticket got exactly one more try.
    expect(row).toMatchObject({ status: 'QUEUED', attempts: 0, last_error: null });
    expect(
      await db
        .selectFrom('audit_logs')
        .selectAll()
        .where('target_id', '=', id)
        .where('action', '=', 'PRINT_RETRY')
        .execute(),
    ).toHaveLength(1);
  });
  it.each(['UNKNOWN', 'SENDING', 'SENT'] as const)(
    'refuses a blind retry of %s',
    async (status) => {
      const id = (await testPrint()).json<{ jobId: string }>().jobId;
      await db.updateTable('print_jobs').set({ status }).where('id', '=', id).execute();
      expect((await post(`/v1/printing/jobs/${id}/retry`)).statusCode).toBe(409);
    },
  );
  it.each(['UNKNOWN', 'SENT'] as const)(
    'creates one separately identified labeled reprint of %s',
    async (status) => {
      const id = (await testPrint()).json<{ jobId: string }>().jobId;
      await db.updateTable('print_jobs').set({ status }).where('id', '=', id).execute();
      const key = `reprint-${status}`;
      const first = await post(
        `/v1/printing/jobs/${id}/reprint`,
        'Checked paper; need a copy',
        key,
      );
      expect(first.statusCode).toBe(200);
      const copyId = first.json<{ jobId: string }>().jobId;
      expect(copyId).not.toBe(id);
      await db.deleteFrom('idempotency_keys').execute();
      expect(
        (await post(`/v1/printing/jobs/${id}/reprint`, 'Checked paper; need a copy', key)).json(),
      ).toEqual({ jobId: copyId });
      const copies = await db
        .selectFrom('print_jobs')
        .selectAll()
        .where('reprint_of', '=', id)
        .execute();
      expect(copies).toHaveLength(1);
      expect(copies[0]).toMatchObject({
        id: copyId,
        reprint_reason: 'Checked paper; need a copy',
        status: 'QUEUED',
      });
      expect(JSON.stringify(copies[0]!.document)).toContain('** REPRINT **');
      expect(
        (
          await db
            .selectFrom('print_jobs')
            .select('status')
            .where('id', '=', id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe(status);
    },
  );
  it('refuses reprints of queued work and actions on absent jobs', async () => {
    const id = (await testPrint()).json<{ jobId: string }>().jobId;
    expect((await post(`/v1/printing/jobs/${id}/reprint`)).statusCode).toBe(409);
    expect((await post(`/v1/printing/jobs/${systemIdGen.next()}/retry`)).statusCode).toBe(404);
    expect((await post(`/v1/printing/jobs/${id}/reroute`)).statusCode).toBe(409);
  });
  // Runbook gap (M10-T09): an uncertain job kept the alert red forever. A manager now records
  // that they checked the paper; the job keeps its status, the alert stops counting it.
  const check = (id: string, outcome: string, reason = 'Ticket was on the rail', key?: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/printing/jobs/${id}/check`,
      payload: { reason, outcome },
      headers: { ...staff.manager.headers, 'idempotency-key': key ?? `check-${++counter}` },
    });
  const attention = async () =>
    (
      await app.inject({
        method: 'GET',
        url: '/v1/printing/health',
        headers: staff.cashier.headers,
      })
    ).json<{ attention: number }>().attention;
  it('a manager marks an uncertain job checked: the alert stops counting it, the record stays', async () => {
    const id = (await testPrint()).json<{ jobId: string }>().jobId;
    await db.updateTable('print_jobs').set({ status: 'UNKNOWN' }).where('id', '=', id).execute();
    const before = await attention();
    const cashier = await app.inject({
      method: 'POST',
      url: `/v1/printing/jobs/${id}/check`,
      payload: { reason: 'x', outcome: 'PRINTED' },
      headers: { ...staff.cashier.headers, 'idempotency-key': 'cashier-check' },
    });
    expect(cashier.statusCode).toBe(403);
    const response = await check(id, 'PRINTED', 'Ticket was on the rail', 'check-printed');
    expect(response.statusCode).toBe(200);
    expect(await attention()).toBe(before - 1);
    const row = await db
      .selectFrom('print_jobs')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'UNKNOWN', checked_outcome: 'PRINTED' });
    expect(row.checked_at).not.toBeNull();
    const snapshot = (
      await app.inject({ method: 'GET', url: '/v1/printing', headers: staff.manager.headers })
    ).json<PrintManagerSnapshot>();
    expect(snapshot.jobs.find((j) => j.id === id)?.checked?.outcome).toBe('PRINTED');
    expect(
      await db
        .selectFrom('audit_logs')
        .select('reason')
        .where('target_id', '=', id)
        .where('action', '=', 'PRINT_CHECK')
        .execute(),
    ).toEqual([{ reason: 'Ticket was on the rail' }]);
    // The same request again answers the same; a new one is refused (already checked).
    await db.deleteFrom('idempotency_keys').execute();
    expect((await check(id, 'PRINTED', 'Ticket was on the rail', 'check-printed')).statusCode).toBe(
      200,
    );
    expect((await check(id, 'NOT_NEEDED')).statusCode).toBe(409);
  });
  it('a failed job can be marked not needed, never printed; sent or waiting jobs cannot be checked', async () => {
    const failed = (await testPrint()).json<{ jobId: string }>().jobId;
    await db.updateTable('print_jobs').set({ status: 'FAILED' }).where('id', '=', failed).execute();
    expect((await check(failed, 'PRINTED')).statusCode).toBe(409);
    expect((await check(failed, 'NOT_NEEDED', 'Wrote the ticket by hand')).statusCode).toBe(200);
    for (const status of ['QUEUED', 'SENDING', 'SENT'] as const) {
      const id = (await testPrint()).json<{ jobId: string }>().jobId;
      await db.updateTable('print_jobs').set({ status }).where('id', '=', id).execute();
      expect((await check(id, 'NOT_NEEDED')).statusCode).toBe(409);
    }
    expect((await check(failed, 'MAYBE')).statusCode).toBe(422);
    // Marked not needed by mistake: a retry still sends it, and undoes the check.
    expect(
      (await post(`/v1/printing/jobs/${failed}/retry`, 'Kitchen needs it after all')).statusCode,
    ).toBe(200);
    expect(
      await db
        .selectFrom('print_jobs')
        .select(['status', 'checked_outcome', 'checked_at'])
        .where('id', '=', failed)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'QUEUED', checked_outcome: null, checked_at: null });
  });
  it('lists jobs that still need someone before checked ones', async () => {
    const snapshot = (
      await app.inject({ method: 'GET', url: '/v1/printing', headers: staff.manager.headers })
    ).json<PrintManagerSnapshot>();
    const firstChecked = snapshot.jobs.findIndex((j) => j.checked !== null);
    expect(firstChecked).toBeGreaterThan(-1);
    expect(snapshot.jobs.slice(firstChecked).every((j) => j.checked !== null)).toBe(true);
  });
  it('a reprint of an uncertain job marks the original checked', async () => {
    const id = (await testPrint()).json<{ jobId: string }>().jobId;
    await db.updateTable('print_jobs').set({ status: 'UNKNOWN' }).where('id', '=', id).execute();
    const before = await attention();
    expect((await post(`/v1/printing/jobs/${id}/reprint`, 'Not on the rail')).statusCode).toBe(200);
    const row = await db
      .selectFrom('print_jobs')
      .select(['status', 'checked_outcome'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'UNKNOWN', checked_outcome: 'REPRINTED' });
    // The copy is new queued work (counted as queued), the uncertain original no longer is.
    expect(await attention()).toBe(before - 1);
  });
  it('checking works while the printer is disabled (nothing is sent)', async () => {
    const id = (await testPrint()).json<{ jobId: string }>().jobId;
    await db.updateTable('print_jobs').set({ status: 'UNKNOWN' }).where('id', '=', id).execute();
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printerId).execute();
    try {
      expect((await check(id, 'NOT_NEEDED', 'Order was cancelled')).statusCode).toBe(200);
    } finally {
      await db.updateTable('printers').set({ enabled: true }).where('id', '=', printerId).execute();
    }
  });
  it('holds test prints and retries when the printer is disabled', async () => {
    const id = (await testPrint()).json<{ jobId: string }>().jobId;
    await db.updateTable('printers').set({ enabled: false }).where('id', '=', printerId).execute();
    expect((await testPrint()).statusCode).toBe(409);
    expect((await post(`/v1/printing/jobs/${id}/retry`)).statusCode).toBe(409);
    await db.updateTable('printers').set({ enabled: true }).where('id', '=', printerId).execute();
  });
});
