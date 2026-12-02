import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemIdGen } from '@cassidys/domain';
import type { TicketDocument } from '@cassidys/printing';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { PrintJobStore } from '../src/production/print-jobs';

/**
 * R-104 (measured 2026-11-23 on the shop's A11 Prime): once a printer is back, the tickets it
 * refused before writing a byte are due at once, not after the rest of their pause. Nothing
 * that may have printed (SENDING, SENT, UNKNOWN) and nothing of another printer moves.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: print queue ready release tests skipped');
describe.skipIf(!base)('print queue: a printer back to ready releases its refused tickets', () => {
  let db: Db, store: PrintJobStore;
  const clock = fakeClock('2026-11-23T20:25:00Z');
  const loc = systemIdGen.next(),
    otherLoc = systemIdGen.next(),
    kitchen = systemIdGen.next(),
    counter = systemIdGen.next(),
    elsewhere = systemIdGen.next();
  const doc = (text: string): TicketDocument => ({
    version: 1,
    columns: 48,
    lines: [{ text, bold: false, invert: false, scale: 1, align: 'left' }],
    feedLines: 4,
    cut: 'partial',
  });
  const at = (ms: number) => new Date(clock.nowMs() + ms);
  const enqueue = (printerId: string, when: Date, location = loc, text = 'TICKET') =>
    store.enqueue({
      id: systemIdGen.next(),
      locationId: location,
      printerId,
      key: systemIdGen.next(),
      document: doc(text),
      now: when,
    });
  const row = (id: string) =>
    db.selectFrom('print_jobs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  /** The spooler's own path for a before-write refusal: claim, then back to QUEUED, due later. */
  const refuse = async (
    location: string,
    when: Date,
    holdMs: number,
    code = 'PRINTER_PAPER_OUT',
  ) => {
    const job = await store.claim(location, 'worker', when, 60_000);
    expect(job).not.toBeNull();
    expect(await store.settle(job!, 'QUEUED', when, code, new Date(when.getTime() + holdMs))).toBe(
      true,
    );
    return job!;
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_print_ready_release'),
      max: 4,
    });
    await resetAndMigrate(db);
    for (const [id, slug] of [
      [loc, 'ready-release'],
      [otherLoc, 'ready-release-other'],
    ] as const)
      await db
        .insertInto('locations')
        .values({
          id,
          slug,
          name: 'Test',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    for (const [id, location] of [
      [kitchen, loc],
      [counter, loc],
      [elsewhere, otherLoc],
    ] as const)
      await db
        .insertInto('printers')
        .values({
          id,
          location_id: location,
          name: id,
          profile: 'escpos',
          transport: 'TCP',
          host: '127.0.0.1',
          queue_name: null,
          enabled: true,
        })
        .execute();
    store = new PrintJobStore(db);
  });
  beforeEach(async () => {
    await db.deleteFrom('printer_health').execute();
    await db.deleteFrom('print_jobs').execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('a refused ticket is due at once; only its due time changes', async () => {
    const id = await enqueue(kitchen, at(0));
    await refuse(loc, at(0), 60_000);
    const held = await row(id);
    expect(await store.claim(loc, 'worker', at(5_000), 60_000)).toBeNull();
    expect(await store.releaseRefusedHolds(loc, kitchen, at(5_000))).toBe(1);
    const after = await row(id);
    expect(after).toEqual({ ...held, available_at: at(5_000) });
    expect(after.attempts).toBe(1);
    // It is claimed on the next turn, as the same job with the same key, once.
    const claimed = await store.claim(loc, 'worker', at(5_000), 60_000);
    expect(claimed).toMatchObject({ id, job_key: held.job_key, attempts: 2 });
    expect(await store.settle(claimed!, 'SENT', at(5_000))).toBe(true);
    expect(await store.claim(loc, 'worker', at(5_000), 60_000)).toBeNull();
    // Nothing held is left: a second release changes nothing.
    expect(await store.releaseRefusedHolds(loc, kitchen, at(5_000))).toBe(0);
  });

  it('two held tickets of the printer keep their order: the oldest goes first', async () => {
    const first = await enqueue(kitchen, at(0), loc, 'FIRST');
    const second = await enqueue(kitchen, at(1), loc, 'SECOND');
    // Both were refused, the second one more recently, so its pause ends sooner.
    await refuse(loc, at(0), 60_000);
    await db
      .updateTable('print_jobs')
      .set({ attempts: 1, last_error: 'PRINTER_PAPER_OUT', available_at: at(2_000) })
      .where('id', '=', second)
      .execute();
    expect(await store.releaseRefusedHolds(loc, kitchen, at(1_000))).toBe(2);
    const a = await store.claim(loc, 'worker', at(1_000), 60_000);
    expect(a?.id).toBe(first);
    expect(await store.settle(a!, 'SENT', at(1_000))).toBe(true);
    const b = await store.claim(loc, 'worker', at(1_000), 60_000);
    expect(b?.id).toBe(second);
  });

  it('UNKNOWN, SENT, FAILED, SENDING and never-refused jobs of that printer do not change at all', async () => {
    // UNKNOWN: an uncertain send; its pause of the printer must stay (never resent).
    const unknown = await enqueue(kitchen, at(0), loc, 'UNKNOWN');
    const u = await store.claim(loc, 'worker', at(0), 60_000);
    expect(await store.settle(u!, 'UNKNOWN', at(0), 'SOCKET_LOST')).toBe(true);
    // SENT and FAILED.
    const sent = await enqueue(kitchen, at(1), loc, 'SENT');
    const failed = await enqueue(kitchen, at(2), loc, 'FAILED');
    await db
      .updateTable('print_jobs')
      .set({ status: 'SENT', sent_at: at(1), last_error: 'OLD', available_at: at(90_000) })
      .where('id', '=', sent)
      .execute();
    await db
      .updateTable('print_jobs')
      .set({ status: 'FAILED', last_error: 'PRINTER_PAPER_OUT', available_at: at(90_000) })
      .where('id', '=', failed)
      .execute();
    // SENDING: being sent right now (a held retry claimed by a worker whose clock ran ahead).
    const sending = await enqueue(kitchen, at(3), loc, 'SENDING');
    await db
      .updateTable('print_jobs')
      .set({
        status: 'SENDING',
        locked_by: 'worker',
        locked_at: at(3),
        attempts: 2,
        last_error: 'PRINTER_PAPER_OUT',
        available_at: at(90_000),
      })
      .where('id', '=', sending)
      .execute();
    // A QUEUED row still holding a worker's lock is not touched either.
    const locked = await enqueue(kitchen, at(4), loc, 'LOCKED');
    await db
      .updateTable('print_jobs')
      .set({
        locked_by: 'worker',
        locked_at: at(4),
        attempts: 1,
        last_error: 'PRINTER_PAPER_OUT',
        available_at: at(90_000),
      })
      .where('id', '=', locked)
      .execute();
    // Never refused: due since it was queued.
    const fresh = await enqueue(kitchen, at(5), loc, 'FRESH');
    // Refused once, but its pause is already over: it is due as it is.
    const due = await enqueue(kitchen, at(6), loc, 'DUE');
    await db
      .updateTable('print_jobs')
      .set({ attempts: 1, last_error: 'PRINTER_PAPER_OUT', available_at: at(7) })
      .where('id', '=', due)
      .execute();
    const ids = [unknown, sent, failed, sending, locked, fresh, due];
    const before = await Promise.all(ids.map(row));
    expect(before[0]?.available_at.getTime()).toBeGreaterThan(at(10_000).getTime());
    expect(await store.releaseRefusedHolds(loc, kitchen, at(10_000))).toBe(0);
    expect(await Promise.all(ids.map(row))).toEqual(before);
  });

  it('a held ticket of another printer, or of another location, does not change', async () => {
    const own = await enqueue(kitchen, at(0), loc, 'KITCHEN');
    await refuse(loc, at(0), 60_000);
    const other = await enqueue(counter, at(1), loc, 'COUNTER');
    await refuse(loc, at(1), 60_000);
    const far = await enqueue(elsewhere, at(2), otherLoc, 'ELSEWHERE');
    await refuse(otherLoc, at(2), 60_000);
    const before = await Promise.all([other, far].map(row));
    expect(await store.releaseRefusedHolds(loc, kitchen, at(3_000))).toBe(1);
    expect((await row(own)).available_at).toEqual(at(3_000));
    expect(await Promise.all([other, far].map(row))).toEqual(before);
    // The counter printer's id under another location's name moves nothing either.
    expect(await store.releaseRefusedHolds(otherLoc, counter, at(3_000))).toBe(0);
    expect(await Promise.all([other, far].map(row))).toEqual(before);
  });

  it('a refusal after the release backs off exactly as before', async () => {
    const id = await enqueue(kitchen, at(0));
    await refuse(loc, at(0), 4_000);
    expect(await store.releaseRefusedHolds(loc, kitchen, at(1_000))).toBe(1);
    // The printer went down again before the ticket went out: the spooler's own pause.
    await refuse(loc, at(1_000), 8_000);
    expect(await row(id)).toMatchObject({
      status: 'QUEUED',
      attempts: 2,
      available_at: at(9_000),
    });
    expect(await store.claim(loc, 'worker', at(8_999), 60_000)).toBeNull();
  });
});
