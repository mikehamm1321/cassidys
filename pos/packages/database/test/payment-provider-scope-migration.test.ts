import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { up } from '../migrations/2026110816_payment_provider_scope';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('additive provider scope migration preserves legacy data', () => {
  let db: Db;
  const paymentId = systemIdGen.next(),
    commandId = systemIdGen.next(),
    cashId = systemIdGen.next();
  const receipt = {
    status: 'CAPTURED',
    providerAccountId: 'old-account',
    providerRef: 'old-reference',
  };
  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_provider_scope_upgrade');
    db = createDb({ connectionString: url });
    // A pre-0816 table fixture tests this migration in isolation. The full-schema
    // confirmed-card suite independently exercises all accounting constraints.
    await sql`DROP SCHEMA public CASCADE; CREATE SCHEMA public;
      CREATE TABLE money_commands(id uuid PRIMARY KEY, request jsonb NOT NULL);
      CREATE TABLE payments(id uuid PRIMARY KEY, command_id uuid, tender_type text NOT NULL,
        provider_account_id text, provider_ref text);
      CREATE UNIQUE INDEX captured_card_source ON payments(provider_account_id,provider_ref) WHERE tender_type='CARD_PRESENT';
      CREATE FUNCTION forbid_test_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Historical data is immutable'; END $$;
      CREATE TRIGGER historical_payment BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION forbid_test_rewrite();
      CREATE TRIGGER historical_receipt BEFORE UPDATE OR DELETE ON money_commands FOR EACH ROW EXECUTE FUNCTION forbid_test_rewrite();
    `.execute(db);
    await sql`INSERT INTO money_commands VALUES(${commandId},${JSON.stringify(receipt)}::jsonb);
    `.execute(db);
    await sql`INSERT INTO payments VALUES(${paymentId},${commandId},'CARD_PRESENT','old-account','old-reference'),
      (${cashId},NULL,'CASH',NULL,NULL)`.execute(db);
    await db.transaction().execute(async (trx) => {
      // Migrations intentionally erase the evolving application schema type.
      await up(trx as unknown as Kysely<unknown>);
    });
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('adds null scope without modifying old captures, cash or immutable receipt content', async () => {
    const rows = await sql<
      Record<string, unknown>
    >`SELECT * FROM payments ORDER BY tender_type`.execute(db);
    expect(rows.rows).toEqual([
      {
        id: paymentId,
        command_id: commandId,
        tender_type: 'CARD_PRESENT',
        provider_account_id: 'old-account',
        provider_ref: 'old-reference',
        provider_name: null,
        provider_environment: null,
      },
      {
        id: cashId,
        command_id: null,
        tender_type: 'CASH',
        provider_account_id: null,
        provider_ref: null,
        provider_name: null,
        provider_environment: null,
      },
    ]);
    expect(
      (
        await sql<{
          request: unknown;
        }>`SELECT request FROM money_commands WHERE id=${commandId}`.execute(db)
      ).rows[0]?.request,
    ).toEqual(receipt);
    await expect(
      sql`UPDATE payments SET provider_name='stripe',provider_environment='TEST' WHERE id=${paymentId}`.execute(
        db,
      ),
    ).rejects.toThrow('Historical data is immutable');
  });

  it('retains legacy uniqueness and rejects half-scopes, malformed identifiers and scopes on cash', async () => {
    await expect(
      sql`INSERT INTO payments(id,command_id,tender_type,provider_account_id,provider_ref)
      VALUES(${systemIdGen.next()},${commandId},'CARD_PRESENT','old-account','old-reference')`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    for (const [tender, name, environment] of [
      ['CARD_PRESENT', 'stripe', null],
      ['CARD_PRESENT', null, 'TEST'],
      ['CARD_PRESENT', 'Stripe', 'TEST'],
      ['CARD_PRESENT', 'stripe', 'test'],
      ['CARD_PRESENT', 's'.repeat(65), 'TEST'],
      ['CASH', 'stripe', 'TEST'],
    ]) {
      await expect(
        sql`INSERT INTO payments(id,command_id,tender_type,provider_account_id,provider_ref,provider_name,provider_environment)
        VALUES(${systemIdGen.next()},${commandId},${tender},'another','reference',${name},${environment})`.execute(
          db,
        ),
      ).rejects.toMatchObject({ code: '23514', constraint: 'payment_provider_scope_shape' });
    }
  });

  it('enforces exact scope in the receipt, including when a caller tries to omit it', async () => {
    const scopedId = systemIdGen.next();
    await sql`INSERT INTO money_commands VALUES(${scopedId},${JSON.stringify({ ...receipt, providerScope: { provider: 'stripe', environment: 'TEST' } })}::jsonb)`.execute(
      db,
    );
    for (const [name, environment] of [
      [null, null],
      ['other', 'TEST'],
      ['stripe', 'LIVE'],
    ]) {
      await expect(
        sql`INSERT INTO payments VALUES(${systemIdGen.next()},${scopedId},'CARD_PRESENT','other-account',${systemIdGen.next()},${name},${environment})`.execute(
          db,
        ),
      ).rejects.toThrow('Card provider scope must match its immutable source receipt');
    }
  });
});
