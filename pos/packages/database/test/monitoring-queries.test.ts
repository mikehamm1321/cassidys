import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import {
  createDb,
  databaseQueriesCheck,
  QUERY_LIMITS,
  queriesCheckFromSessions,
  statementKind,
  type Db,
} from '../src';

/**
 * Support S0 "hub hanging": database requests that run too long, or wait on a lock, hold up
 * everything behind them. The check reports counts, durations and the kind of statement only:
 * never the statement's text (it can hold customer names and phone numbers).
 */
describe('database-queries check: the rules', () => {
  it('uses the limits from the support plan', () => {
    expect(QUERY_LIMITS).toEqual({
      activeWarnMs: 30_000,
      activeCriticalMs: 120_000,
      lockWarnMs: 10_000,
      lockCriticalMs: 60_000,
    });
  });

  it('is fine with nothing slow', () => {
    expect(queriesCheckFromSessions([])).toEqual({
      id: 'database-queries',
      severity: 'ok',
      summary: 'No database request is stuck',
    });
    expect(
      queriesCheckFromSessions([
        { kind: 'SELECT', runningMs: 29_999, lockWaitMs: null, blocking: 0 },
        { kind: 'UPDATE orders', runningMs: 9_999, lockWaitMs: 9_999, blocking: 0 },
      ]).severity,
    ).toBe('ok');
  });

  it('a request running 30 s is a warning, 2 minutes critical, saying who waits behind it', () => {
    const warn = queriesCheckFromSessions([
      { kind: 'UPDATE orders', runningMs: 30_000, lockWaitMs: null, blocking: 0 },
    ]);
    expect(warn.severity).toBe('warning');
    expect(warn.summary).toBe(
      'A database request (UPDATE orders) has been running for 30 seconds. Orders may be slow to save. Restart the hub if it does not clear.',
    );
    const critical = queriesCheckFromSessions([
      { kind: 'UPDATE orders', runningMs: 121_000, lockWaitMs: null, blocking: 2 },
      { kind: 'SELECT', runningMs: 45_000, lockWaitMs: null, blocking: 0 },
    ]);
    expect(critical.severity).toBe('critical');
    expect(critical.summary).toBe(
      '2 database requests have been running for up to 2 minutes (the longest: UPDATE orders) and others are waiting behind them. Orders may be slow to save. Restart the hub if it does not clear.',
    );
  });

  it('waiting on a lock 10 s is a warning, a minute critical; a waiter is not also "running"', () => {
    const warn = queriesCheckFromSessions([
      { kind: 'UPDATE orders', runningMs: 200_000, lockWaitMs: 10_000, blocking: 0 },
    ]);
    expect(warn.severity).toBe('warning');
    expect(warn.summary).toBe(
      'A database request (UPDATE orders) has been waiting 10 seconds for another to finish. Orders may not save. Restart the hub if it does not clear.',
    );
    const critical = queriesCheckFromSessions([
      { kind: 'UPDATE orders', runningMs: 61_000, lockWaitMs: 60_000, blocking: 0 },
      { kind: null, runningMs: 20_000, lockWaitMs: 20_000, blocking: 0 },
      { kind: 'SELECT', runningMs: 40_000, lockWaitMs: null, blocking: 2 },
    ]);
    expect(critical.severity).toBe('critical');
    expect(critical.summary).toBe(
      'A database request (SELECT) has been running for 40 seconds and others are waiting behind it. 2 database requests have been waiting up to 60 seconds for another to finish (the longest: UPDATE orders). Orders may not save. Restart the hub if it does not clear.',
    );
  });

  it('takes limits from the caller (tests, a slower shop)', () => {
    const limits = { activeWarnMs: 100, activeCriticalMs: 200, lockWarnMs: 50, lockCriticalMs: 80 };
    const s = (runningMs: number, lockWaitMs: number | null) => [
      { kind: null, runningMs, lockWaitMs, blocking: 0 },
    ];
    expect(queriesCheckFromSessions(s(99, null), limits).severity).toBe('ok');
    expect(queriesCheckFromSessions(s(150, null), limits).severity).toBe('warning');
    expect(queriesCheckFromSessions(s(200, null), limits).severity).toBe('critical');
    expect(queriesCheckFromSessions(s(500, 49), limits).severity).toBe('ok');
    expect(queriesCheckFromSessions(s(500, 60), limits).severity).toBe('warning');
    expect(queriesCheckFromSessions(s(500, 80), limits).severity).toBe('critical');
    expect(queriesCheckFromSessions(s(150, null), limits).summary).toMatch(
      /^A database request has been running for 0 seconds\./,
    );
  });

  it('names a statement by its keyword, and the table only where the table comes first', () => {
    expect(statementKind(['update', null, 'orders'])).toBe('UPDATE orders');
    expect(statementKind(['INSERT', 'public', 'order_items'])).toBe('INSERT order_items');
    expect(statementKind(['delete', 'outbox_events', null])).toBe('DELETE outbox_events');
    // After SELECT comes a column, a function or a value: only the keyword.
    expect(statementKind(['select', 'customer_name', null])).toBe('SELECT');
    // An unknown first word could be anything: not repeated.
    expect(statementKind(['jane', 'smith', null])).toBeNull();
    expect(statementKind(null)).toBeNull();
    expect(statementKind(['update', null, 'x'.repeat(100)])?.length).toBe(60);
  });
});

const base = testDatabaseBaseUrl();
if (!base) console.warn('[database] no TEST_DATABASE_URL: database-queries tests skipped');

describe.skipIf(!base)('database-queries check against PostgreSQL', () => {
  let db: Db;
  let url: string;
  const clients: pg.Client[] = [];
  const PLANTED = 'Jane Planted 831-555-0142';

  async function client(applicationName = 'cassidys-hub'): Promise<pg.Client> {
    const c = new pg.Client({ connectionString: url, application_name: applicationName });
    await c.connect();
    clients.push(c);
    return c;
  }
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const short = {
    activeWarnMs: 150,
    activeCriticalMs: 60_000,
    lockWarnMs: 100,
    lockCriticalMs: 60_000,
  };

  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_monitoring_queries');
    db = createDb({ connectionString: url, max: 2, applicationName: 'cassidys-monitor' });
    const setup = await client();
    await setup.query('drop table if exists s0c_probe');
    await setup.query('create table s0c_probe (id int primary key, note text)');
    await setup.query("insert into s0c_probe values (1, 'start')");
  });
  afterAll(async () => {
    for (const c of clients) await c.end().catch(() => undefined);
    await db.destroy();
  });

  it('ignores its own session and idle ones, even with zero limits', async () => {
    await client(); // connected, idle
    const zero = { activeWarnMs: 0, activeCriticalMs: 0, lockWarnMs: 0, lockCriticalMs: 0 };
    expect((await databaseQueriesCheck(db, zero)).severity).toBe('ok');
  });

  it('sees a blocked update and a long request, never repeating the statement text', async () => {
    const holder = await client();
    const waiter = await client();
    const sleeper = await client();
    const backup = await client('pg_dump');
    await holder.query('begin');
    await holder.query("update s0c_probe set note = 'held' where id = 1");
    const blocked = waiter.query(`update "s0c_probe" set note = '${PLANTED}' where id = 1`);
    const slept = sleeper.query(`select pg_sleep(2), '${PLANTED}'`);
    const dumped = backup.query('select pg_sleep(2)'); // the nightly backup: not counted
    try {
      await pause(400);
      const warn = await databaseQueriesCheck(db, short);
      const critical = await databaseQueriesCheck(db, { ...short, lockCriticalMs: 200 });
      // First: nothing of the statements' text or values is in what the phone would show.
      for (const result of [warn, critical]) {
        const shown = JSON.stringify(result);
        expect(shown).not.toContain('Jane');
        expect(shown).not.toContain('555');
        expect(shown).not.toContain('held');
        expect(shown).not.toContain('pg_sleep');
      }
      expect(warn.id).toBe('database-queries');
      expect(warn.severity).toBe('warning');
      expect(warn.summary).toMatch(
        /^A database request \(SELECT\) has been running for 0 seconds\. A database request \(UPDATE s0c_probe\) has been waiting 0 seconds for another to finish\./,
      );
      expect(critical.severity).toBe('critical');
    } finally {
      await holder.query('rollback');
      await blocked;
      await slept;
      await dumped;
    }
    expect((await databaseQueriesCheck(db, short)).severity).toBe('ok');
    expect((await databaseQueriesCheck(db)).severity).toBe('ok');
  });
});
