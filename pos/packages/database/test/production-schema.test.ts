import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';

const baseUrl = testDatabaseBaseUrl();
if (!baseUrl)
  console.warn('[database] TEST_DATABASE_URL not set: skipping production schema tests');
describe.skipIf(!baseUrl)('production schema', () => {
  let db: Db;
  let url: string;
  const loc = systemIdGen.next();
  const other = systemIdGen.next();
  const printer = systemIdGen.next();
  const foreignPrinter = systemIdGen.next();
  const station = systemIdGen.next();
  const order = systemIdGen.next();
  const menu = systemIdGen.next();
  const ticket = systemIdGen.next();
  const job = systemIdGen.next();
  beforeAll(async () => {
    url = await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_production_schema');
    db = createDb({ connectionString: url, max: 2 });
    await resetAndMigrate(db);
    for (const id of [loc, other]) {
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id,
          name: 'Test',
          timezone: 'America/Los_Angeles',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    }
    await sql`insert into menu_versions (id, location_id, version, document, checksum) values (${menu}, ${loc}, 1, '{}', 'test')`.execute(
      db,
    );
    await sql`insert into orders (id, location_id, channel, fulfillment_type, fulfillment_status, revision, menu_version_id, subtotal_cents, discount_cents, fee_cents, tax_cents, total_cents, created_device_id, created_at, updated_at) values (${order}, ${loc}, 'POS', 'PICKUP', 'IN_PRODUCTION', 1, ${menu}, 0, 0, 0, 0, 0, 'test', now(), now())`.execute(
      db,
    );
    await sql`insert into order_revisions (order_id, revision, snapshot, device_id, created_at) values (${order}, 1, '{}', 'test', now())`.execute(
      db,
    );
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('creates all group-H tables', async () => {
    const names = (await db.introspection.getTables()).map((t) => t.name);
    for (const name of [
      'printers',
      'kitchen_stations',
      'routing_rules',
      'production_tickets',
      'production_items',
      'production_events',
      'print_jobs',
    ])
      expect(names).toContain(name);
  });

  it('keeps printer configuration separate from station routing and rejects cross-location links', async () => {
    for (const [id, location] of [
      [printer, loc],
      [foreignPrinter, other],
    ]) {
      await sql`insert into printers (id, location_id, name, profile, transport, host) values (${id}, ${location}, 'Fake', 'escpos', 'TCP', '127.0.0.1')`.execute(
        db,
      );
    }
    await sql`insert into kitchen_stations (id, location_id, name, primary_printer_id) values (${station}, ${loc}, 'Make line', ${printer})`.execute(
      db,
    );
    await expect(
      sql`update kitchen_stations set backup_printer_id=${foreignPrinter} where id=${station}`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      sql`update printers set profile='guessed' where id=${printer}`.execute(db),
    ).rejects.toThrow(/check constraint/);
    await expect(sql`update printers set port=0 where id=${printer}`.execute(db)).rejects.toThrow(
      /check constraint/,
    );
    await expect(
      sql`update printers set transport='WINDOWS', host=null where id=${printer}`.execute(db),
    ).rejects.toThrow(/check constraint/);
  });

  it('accepts item/category/all routing, rejects ambiguous and duplicate rules', async () => {
    for (const [kind, target] of [
      ['ITEM', 'pizza'],
      ['CATEGORY', 'sides'],
      ['ALL', null],
    ]) {
      await sql`insert into routing_rules (id, location_id, station_id, target_type, target_id) values (${systemIdGen.next()}, ${loc}, ${station}, ${kind}, ${target})`.execute(
        db,
      );
    }
    await expect(
      sql`insert into routing_rules (id, location_id, station_id, target_type, target_id) values (${systemIdGen.next()}, ${loc}, ${station}, 'ALL', 'pizza')`.execute(
        db,
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`insert into routing_rules (id, location_id, station_id, target_type) values (${systemIdGen.next()}, ${loc}, ${station}, 'ALL')`.execute(
        db,
      ),
    ).rejects.toThrow(/unique constraint/);
  });

  it('pins one production ticket per order revision and station, with independent item snapshots', async () => {
    await sql`insert into production_tickets (id, location_id, order_id, order_revision, station_id, kind) values (${ticket}, ${loc}, ${order}, 1, ${station}, 'ORIGINAL')`.execute(
      db,
    );
    await expect(
      sql`insert into production_tickets (id, location_id, order_id, order_revision, station_id, kind) values (${systemIdGen.next()}, ${loc}, ${order}, 1, ${station}, 'ORIGINAL')`.execute(
        db,
      ),
    ).rejects.toThrow(/unique constraint/);
    await expect(
      sql`update production_tickets set order_revision=2 where id=${ticket}`.execute(db),
    ).rejects.toThrow(/foreign key/);
    await sql`insert into production_items (ticket_id, line_id, position, quantity, kitchen) values (${ticket}, 'removed-later', 0, 2, '{"name":"LG PIZZA","modifiers":[]}')`.execute(
      db,
    );
    await expect(
      sql`update production_items set quantity=0 where ticket_id=${ticket}`.execute(db),
    ).rejects.toThrow(/check constraint/);
    const row = await sql<{
      kitchen: unknown;
    }>`select kitchen from production_items where ticket_id=${ticket}`.execute(db);
    expect(row.rows[0]?.kitchen).toEqual({ name: 'LG PIZZA', modifiers: [] });
  });

  it('stores append-only sequenced production events with command deduplication', async () => {
    const id = systemIdGen.next();
    const insert = () =>
      sql`insert into production_events (id, location_id, ticket_id, seq, type, payload, idempotency_key, device_id) values (${systemIdGen.next()}, ${loc}, ${ticket}, 1, 'FIRED', '{}', 'fire-1', 'test')`.execute(
        db,
      );
    await insert();
    await expect(insert()).rejects.toThrow(/unique constraint/);
    await expect(
      sql`insert into production_events (id, location_id, ticket_id, seq, type, payload, idempotency_key, device_id) values (${id}, ${loc}, ${ticket}, 2, 'BUMPED', '{}', 'fire-1', 'test')`.execute(
        db,
      ),
    ).rejects.toThrow(/unique constraint/);
    await expect(
      sql`update production_events set type='RECALLED' where ticket_id=${ticket}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`delete from production_events where ticket_id=${ticket}`.execute(db),
    ).rejects.toThrow(/append-only/);
  });

  it('deduplicates durable jobs and requires a reason for an explicit reprint', async () => {
    await sql`insert into print_jobs (id, location_id, printer_id, ticket_id, job_key, document) values (${job}, ${loc}, ${printer}, ${ticket}, 'order/station/1', '{"lines":["2x LG PIZZA"]}')`.execute(
      db,
    );
    await expect(
      sql`insert into print_jobs (id, location_id, printer_id, ticket_id, job_key, document) values (${systemIdGen.next()}, ${loc}, ${printer}, ${ticket}, 'order/station/1', '{}')`.execute(
        db,
      ),
    ).rejects.toThrow(/unique constraint/);
    await expect(
      sql`insert into print_jobs (id, location_id, printer_id, job_key, document, reprint_of) values (${systemIdGen.next()}, ${loc}, ${printer}, 'reprint-no-reason', '{}', ${job})`.execute(
        db,
      ),
    ).rejects.toThrow(/check constraint/);
    await sql`insert into print_jobs (id, location_id, printer_id, job_key, document, reprint_of, reprint_reason) values (${systemIdGen.next()}, ${loc}, ${printer}, 'reprint-1', '{}', ${job}, 'Paper damaged')`.execute(
      db,
    );
    await expect(
      sql`update print_jobs set printer_id=${foreignPrinter} where id=${job}`.execute(db),
    ).rejects.toThrow(/foreign key/);
  });

  it('preserves pending work across connections and represents uncertain delivery', async () => {
    await db.destroy();
    db = createDb({ connectionString: url, max: 2 });
    const result = await sql<{
      status: string;
      attempts: number;
      document: unknown;
    }>`select status, attempts, document from print_jobs where id=${job}`.execute(db);
    expect(result.rows[0]).toEqual({
      status: 'QUEUED',
      attempts: 0,
      document: { lines: ['2x LG PIZZA'] },
    });
    await sql`update print_jobs set status='UNKNOWN', attempts=1, last_error='Connection lost after write' where id=${job}`.execute(
      db,
    );
    await expect(
      sql`update print_jobs set attempts=-1 where id=${job}`.execute(db),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`update print_jobs set status='MAGIC' where id=${job}`.execute(db),
    ).rejects.toThrow(/check constraint/);
    await expect(
      sql`update print_jobs set locked_by='worker' where id=${job}`.execute(db),
    ).rejects.toThrow(/check constraint/);
  });

  it('rejects cross-location tickets, events, jobs and routing even with valid IDs', async () => {
    const foreignStation = systemIdGen.next();
    await sql`insert into kitchen_stations (id, location_id, name) values (${foreignStation}, ${other}, 'Other kitchen')`.execute(
      db,
    );
    await expect(
      sql`insert into routing_rules (id, location_id, station_id, target_type) values (${systemIdGen.next()}, ${loc}, ${foreignStation}, 'ALL')`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      sql`insert into production_tickets (id, location_id, order_id, order_revision, station_id, kind) values (${systemIdGen.next()}, ${other}, ${order}, 1, ${foreignStation}, 'ORIGINAL')`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      sql`insert into production_events (id, location_id, ticket_id, seq, type, payload, idempotency_key, device_id) values (${systemIdGen.next()}, ${other}, ${ticket}, 2, 'BUMPED', '{}', 'foreign-command', 'test')`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      sql`insert into print_jobs (id, location_id, printer_id, ticket_id, job_key, document) values (${systemIdGen.next()}, ${other}, ${foreignPrinter}, ${ticket}, 'foreign-ticket', '{}')`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      sql`insert into print_jobs (id, location_id, printer_id, job_key, document, reprint_of, reprint_reason) values (${systemIdGen.next()}, ${other}, ${foreignPrinter}, 'foreign-reprint', '{}', ${job}, 'Test')`.execute(
        db,
      ),
    ).rejects.toThrow(/foreign key/);
  });
});
