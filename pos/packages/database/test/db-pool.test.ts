import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, DB_DEFAULTS, poolOf, type Db } from '../src/db';

/**
 * Pool safety: a dropped idle connection (PostgreSQL restarted) must not stop the hub, and a
 * hung statement or a forgotten open transaction must not hold a request forever.
 */
const base = testDatabaseBaseUrl();

describe('database pool options', () => {
  it('defaults: 5 s to connect, 15 s per statement, 30 s idle in a transaction', () => {
    expect(DB_DEFAULTS).toEqual({
      connectionTimeoutMillis: 5000,
      statementTimeoutMillis: 15000,
      idleInTransactionTimeoutMillis: 30000,
    });
    const db = createDb({ connectionString: 'postgres://nobody@localhost:1/none' });
    const pool = poolOf(db);
    expect(pool?.options).toMatchObject({
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
      idle_in_transaction_session_timeout: 30000,
    });
    expect(pool?.listenerCount('error')).toBe(1);
    void db.destroy();
  });

  it('an emitted pool error goes to onPoolError and does not throw, even if the reporter throws', () => {
    const seen: string[] = [];
    const db = createDb({
      connectionString: 'postgres://nobody@localhost:1/none',
      onPoolError: (error) => {
        seen.push((error as Error & { code?: string }).code ?? '');
        throw new Error('reporter broke');
      },
    });
    const error = Object.assign(new Error('terminating connection'), { code: '57P01' });
    expect(() => poolOf(db)?.emit('error', error)).not.toThrow();
    expect(seen).toEqual(['57P01']);
    void db.destroy();
  });

  it('the default report is one stderr line with the code only, never the detail', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const db = createDb({ connectionString: 'postgres://nobody@localhost:1/none' });
      const error = Object.assign(new Error('Synthetic message row 4321'), {
        code: '57P01',
        detail: 'Key (phone)=(5550100) synthetic detail',
      });
      poolOf(db)?.emit('error', error);
      expect(write).toHaveBeenCalledTimes(1);
      const line = String(write.mock.calls[0]?.[0]);
      expect(line).toContain('57P01');
      expect(line).not.toContain('5550100');
      expect(line).not.toContain('Synthetic');
      expect(line.endsWith('\n')).toBe(true);
      expect(line.trimEnd().includes('\n')).toBe(false);
      void db.destroy();
    } finally {
      write.mockRestore();
    }
  });
});

describe.skipIf(!base)('database pool against PostgreSQL', () => {
  let url: string;
  let admin: Db;
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_pool');
    admin = createDb({ connectionString: url, max: 1, applicationName: 'cassidys-pool-admin' });
  });
  afterAll(async () => {
    await admin.destroy();
  });

  it('every connection carries the default timeouts', async () => {
    const db = createDb({ connectionString: url, max: 1 });
    try {
      const row = await sql<{ s: string; i: string }>`
        select current_setting('statement_timeout') as s,
               current_setting('idle_in_transaction_session_timeout') as i`.execute(db);
      expect(row.rows[0]).toEqual({ s: '15s', i: '30s' });
    } finally {
      await db.destroy();
    }
  });

  it('statementTimeoutMillis 0 leaves the server setting (no limit) for the migration CLI', async () => {
    const db = createDb({ connectionString: url, max: 1, statementTimeoutMillis: 0 });
    try {
      const row = await sql<{
        s: string;
      }>`select current_setting('statement_timeout') as s`.execute(db);
      expect(row.rows[0]?.s).toBe('0');
    } finally {
      await db.destroy();
    }
  });

  it('cancels a statement that runs past the statement timeout with a clear error', async () => {
    const db = createDb({ connectionString: url, max: 1, statementTimeoutMillis: 200 });
    try {
      const started = Date.now();
      const error: unknown = await sql`select pg_sleep(5)`.execute(db).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/canceling statement due to statement timeout/);
      expect(error).toMatchObject({ code: '57014' });
      expect(Date.now() - started).toBeLessThan(4000);
      // The connection is still good afterwards.
      expect((await sql<{ n: number }>`select 1 as n`.execute(db)).rows).toEqual([{ n: 1 }]);
    } finally {
      await db.destroy();
    }
  });

  it('ends a transaction left idle past the idle-in-transaction timeout, without an unhandled error', async () => {
    const codes: string[] = [];
    const db = createDb({
      connectionString: url,
      max: 1,
      idleInTransactionTimeoutMillis: 200,
      onPoolError: (error) => codes.push((error as Error & { code?: string }).code ?? 'NONE'),
    });
    try {
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`select 1`.execute(trx);
          await new Promise((resolve) => setTimeout(resolve, 800));
          await sql`select 1`.execute(trx);
        }),
      ).rejects.toThrow();
      // Reported through the callback, not thrown (Vitest fails the file on an uncaught
      // exception). The server's FATAL comes first; pg may follow it with a code-less
      // "Connection terminated unexpectedly".
      expect(codes[0]).toBe('25P03');
      expect((await sql<{ n: number }>`select 1 as n`.execute(db)).rows).toEqual([{ n: 1 }]);
    } finally {
      await db.destroy();
    }
  });

  it('an idle connection killed by the server is reported and the next query reconnects', async () => {
    const codes: string[] = [];
    const db = createDb({
      connectionString: url,
      max: 1,
      applicationName: 'cassidys-pool-victim',
      onPoolError: (error) => codes.push((error as Error & { code?: string }).code ?? 'NONE'),
    });
    try {
      await sql`select 1`.execute(db); // leaves one idle client in the pool
      await sql`
        select pg_terminate_backend(pid) from pg_stat_activity
        where application_name = 'cassidys-pool-victim' and datname = current_database()`.execute(
        admin,
      );
      for (let i = 0; i < 50 && codes.length === 0; i++)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(codes).toEqual(['57P01']);
      expect((await sql<{ n: number }>`select 1 as n`.execute(db)).rows).toEqual([{ n: 1 }]);
    } finally {
      await db.destroy();
    }
  });
});
