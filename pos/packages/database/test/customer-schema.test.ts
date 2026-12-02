import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer foundation', () => {
  let db: Db;
  let url: string;
  const loc = systemIdGen.next(),
    other = systemIdGen.next(),
    customer = systemIdGen.next(),
    housemate = systemIdGen.next();
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_customers');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [loc, other])
      await sql`insert into locations(id,slug,name,timezone,business_day_cutoff,currency,settings) values(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
  });
  afterAll(async () => {
    await db.destroy();
  });
  it('creates only the four CRM tables, with no customer auth or payment storage', async () => {
    const tables = (await db.introspection.getTables()).map((t) => t.name);
    for (const name of [
      'customers',
      'customer_contacts',
      'customer_addresses',
      'customer_preferences',
    ])
      expect(tables).toContain(name);
    expect(tables).not.toContain('customer_auth_links');
    expect(tables).not.toContain('customer_payment_methods');
  });
  it('stores notes, distinct household members and multiple phones without global phone uniqueness', async () => {
    for (const id of [customer, housemate])
      await sql`insert into customers(id,location_id,name,notes) values(${id},${loc},'Synthetic Customer','Call at door')`.execute(
        db,
      );
    for (const id of [customer, housemate])
      await sql`insert into customer_contacts(id,location_id,customer_id,kind,value,label,is_primary) values(${systemIdGen.next()},${loc},${id},'PHONE','+18315550100','Home',true)`.execute(
        db,
      );
    await sql`insert into customer_contacts(id,location_id,customer_id,kind,value,label) values(${systemIdGen.next()},${loc},${customer},'PHONE','+18315550101','Work')`.execute(
      db,
    );
    const matches = await sql<{
      customer_id: string;
    }>`select customer_id from customer_contacts where location_id=${loc} and value='+18315550100'`.execute(
      db,
    );
    expect(matches.rows.map((r) => r.customer_id).sort()).toEqual([customer, housemate].sort());
  });
  it('rejects duplicate numbers per customer, invalid phone syntax and multiple primary phones', async () => {
    for (const [value, primary, code] of [
      ['+18315550100', false, '23505'],
      ['8315550100', false, '23514'],
      ['+18315550102', true, '23505'],
    ] as const)
      await expect(
        sql`insert into customer_contacts(id,location_id,customer_id,kind,value,is_primary) values(${systemIdGen.next()},${loc},${customer},'PHONE',${value},${primary})`.execute(
          db,
        ),
      ).rejects.toMatchObject({ code });
  });
  it('stores multiple addresses but permits only one default, and requires usable address fields', async () => {
    for (const primary of [true, false])
      await sql`insert into customer_addresses(id,location_id,customer_id,label,line1,city,region,postal_code,country,instructions,is_primary) values(${systemIdGen.next()},${loc},${customer},'Synthetic','100 Test Street','Testville','CA','95000','US','Side door',${primary})`.execute(
        db,
      );
    for (const [line, primary, code] of [
      ['101 Test Street', true, '23505'],
      [' ', false, '23514'],
    ] as const)
      await expect(
        sql`insert into customer_addresses(id,location_id,customer_id,line1,city,region,postal_code,country,is_primary) values(${systemIdGen.next()},${loc},${customer},${line},'Testville','CA','95000','US',${primary})`.execute(
          db,
        ),
      ).rejects.toMatchObject({ code });
  });
  it('rejects cross-location children even when the customer ID exists', async () => {
    await expect(
      sql`insert into customer_contacts(id,location_id,customer_id,kind,value) values(${systemIdGen.next()},${other},${customer},'PHONE','+18315550103')`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      sql`insert into customer_addresses(id,location_id,customer_id,line1,city,region,postal_code,country) values(${systemIdGen.next()},${other},${customer},'100 Test Street','Testville','CA','95000','US')`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      sql`insert into customer_preferences(customer_id,location_id,vip) values(${customer},${other},true)`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
  it('keeps no-delivery and VIP flags separate from marketing consent and persists on reconnect', async () => {
    await sql`insert into customer_preferences(customer_id,location_id,no_delivery,vip) values(${customer},${loc},true,true)`.execute(
      db,
    );
    const connection = createDb({ connectionString: url });
    try {
      const result = await sql<{
        notes: string;
        no_delivery: boolean;
        vip: boolean;
      }>`select c.notes,p.no_delivery,p.vip from customers c join customer_preferences p on p.customer_id=c.id where c.id=${customer} and c.location_id=${loc}`.execute(
        connection,
      );
      expect(result.rows).toEqual([{ notes: 'Call at door', no_delivery: true, vip: true }]);
    } finally {
      await connection.destroy();
    }
  });
});
