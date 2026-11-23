import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import {
  createDb,
  databaseQueriesCheck,
  QUERY_LIMITS,
  queriesCheckFromSessions,
  statementKind,
  type BusySession,
  type Db,
} from '../src';

/**
 * Support S0 "hub hanging": database requests that run too long, or wait on a lock, hold up
 * everything behind them. The check reports counts, durations and the kind of statement only:
 * never the statement's text (it can hold customer names and phone numbers).
 */
/** A session for the pure rules: idle and harmless unless told otherwise. */
let nextPid = 100;
function session(overrides: Partial<BusySession> = {}): BusySession {
  nextPid += 1;
  return {
    pid: nextPid,
    owner: 'hub',
    state: 'active',
    kind: null,
    runningMs: 0,
    transactionMs: null,
    lockWaitMs: null,
    blockedBy: [],
    holdsLocks: false,
    idleWork: false,
    ...overrides,
  };
}

describe('database-queries check: the rules', () => {
  it('uses the limits from the support plan', () => {
    expect(QUERY_LIMITS).toEqual({
      activeWarnMs: 30_000,
      activeCriticalMs: 120_000,
      lockWarnMs: 10_000,
      lockCriticalMs: 60_000,
      transactionWarnMs: 5 * 60_000,
      transactionCriticalMs: 30 * 60_000,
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
        session({ kind: 'SELECT', runningMs: 29_999 }),
        session({ kind: 'UPDATE orders', runningMs: 9_999, lockWaitMs: 9_999 }),
        session({ state: 'idle-in-transaction', transactionMs: 299_999, holdsLocks: true }),
        // A long transaction that holds no lock on a table or a row holds nobody up.
        session({ state: 'idle-in-transaction', transactionMs: 3_600_000, holdsLocks: false }),
      ]).severity,
    ).toBe('ok');
  });

  it('a request running 30 s is a warning, 2 minutes critical (a tool not bound by the hub timeout)', () => {
    const warn = queriesCheckFromSessions([
      session({ owner: 'other', kind: 'UPDATE orders', runningMs: 30_000 }),
    ]);
    expect(warn.severity).toBe('warning');
    expect(warn.summary).toBe(
      'A database request (UPDATE orders) has been running for 30 seconds. Orders may be slow to save. Something outside the hub (a database tool or an update) is holding it; close that tool.',
    );
    const critical = queriesCheckFromSessions([
      session({ kind: 'UPDATE orders', runningMs: 121_000 }),
      session({ kind: 'SELECT', runningMs: 45_000 }),
    ]);
    expect(critical.severity).toBe('critical');
    expect(critical.summary).toBe(
      '2 database requests have been running for up to 2 minutes (the longest: UPDATE orders). Orders may be slow to save. Restart the hub if it does not clear.',
    );
  });

  it('a request waiting on its client or a LISTEN is not running', () => {
    expect(
      queriesCheckFromSessions([session({ runningMs: 600_000, idleWork: true })]).severity,
    ).toBe('ok');
  });

  it('names the blocker whatever its state: an idle transaction outside the hub', () => {
    const holder = session({
      owner: 'other',
      state: 'idle-in-transaction',
      kind: 'UPDATE orders',
      runningMs: null,
      transactionMs: 190_000,
      holdsLocks: true,
    });
    const result = queriesCheckFromSessions([
      holder,
      session({
        kind: 'UPDATE orders',
        runningMs: 12_000,
        lockWaitMs: 12_000,
        blockedBy: [holder.pid],
      }),
    ]);
    expect(result.severity).toBe('warning');
    expect(result.summary).toBe(
      'A database request (UPDATE orders) has been waiting 12 seconds for another to finish. It is held up by a database session doing nothing with a transaction open for 3 minutes (its last request: UPDATE orders). Orders may not save. Something outside the hub (a database tool or an update) is holding it; close that tool.',
    );
  });

  it('says to restart the hub when the blocker is the hub, and follows a chain to its root', () => {
    const root = session({
      kind: 'DELETE outbox_events',
      runningMs: 14_000,
      transactionMs: 14_000,
      holdsLocks: true,
    });
    const middle = session({
      kind: 'UPDATE orders',
      runningMs: 13_000,
      lockWaitMs: 13_000,
      blockedBy: [root.pid],
      holdsLocks: true,
    });
    const result = queriesCheckFromSessions([
      root,
      middle,
      session({
        kind: 'UPDATE orders',
        runningMs: 61_000,
        lockWaitMs: 60_000,
        blockedBy: [middle.pid],
      }),
    ]);
    expect(result.severity).toBe('critical');
    expect(result.summary).toBe(
      '2 database requests have been waiting up to 60 seconds for another to finish (the longest: UPDATE orders). They are held up by a database request (DELETE outbox_events) running for 14 seconds with a transaction open for 14 seconds. Orders may not save. Restart the hub if it does not clear.',
    );
  });

  it('waiting on a lock 10 s is a warning, a minute critical; the backup is not blamed as the hub', () => {
    const dump = session({
      owner: 'backup',
      state: 'active',
      kind: 'COPY orders',
      runningMs: 900_000,
      transactionMs: 900_000,
      holdsLocks: true,
    });
    const warn = queriesCheckFromSessions([
      dump,
      session({
        owner: 'other',
        kind: 'ALTER orders',
        runningMs: 10_000,
        lockWaitMs: 10_000,
        blockedBy: [dump.pid],
      }),
    ]);
    expect(warn.severity).toBe('warning');
    expect(warn.summary).toBe(
      'A database request (ALTER orders) has been waiting 10 seconds for another to finish. It is held up by a database request (COPY orders) running for 15 minutes with a transaction open for 15 minutes. Orders may not save. The backup is holding it; it clears by itself when the backup ends.',
    );
    const critical = queriesCheckFromSessions([
      session({
        kind: 'UPDATE orders',
        runningMs: 61_000,
        lockWaitMs: 60_000,
        blockedBy: [99_999],
      }),
    ]);
    expect(critical.severity).toBe('critical');
    // The blocker is gone or out of sight: the old advice.
    expect(critical.summary).toBe(
      'A database request (UPDATE orders) has been waiting 60 seconds for another to finish. Orders may not save. Restart the hub if it does not clear.',
    );
  });

  it('a transaction open 5 minutes holding locks is a warning, 30 critical, with nobody waiting', () => {
    const open = (transactionMs: number, owner: BusySession['owner'] = 'other') =>
      session({
        owner,
        state: 'idle-in-transaction',
        kind: 'UPDATE orders',
        runningMs: null,
        transactionMs,
        holdsLocks: true,
      });
    const warn = queriesCheckFromSessions([open(300_000)]);
    expect(warn.severity).toBe('warning');
    expect(warn.summary).toBe(
      'There is a database session doing nothing with a transaction open for 5 minutes (its last request: UPDATE orders), holding locks. Orders may not save if they need what it holds. Something outside the hub (a database tool or an update) is holding it; close that tool.',
    );
    const critical = queriesCheckFromSessions([open(1_800_000), open(400_000, 'hub')]);
    expect(critical.severity).toBe('critical');
    expect(critical.summary).toBe(
      '2 database sessions have kept a transaction open while holding locks; the longest is a database session doing nothing with a transaction open for 30 minutes (its last request: UPDATE orders). Orders may not save if they need what it holds. Something outside the hub (a database tool or an update) is holding it; close that tool. Restart the hub if it does not clear.',
    );
    // The backup's long transaction is how it works.
    expect(queriesCheckFromSessions([open(3_600_000, 'backup')]).severity).toBe('ok');
  });

  it('takes limits from the caller (tests, a slower shop)', () => {
    const limits = {
      activeWarnMs: 100,
      activeCriticalMs: 200,
      lockWarnMs: 50,
      lockCriticalMs: 80,
      transactionWarnMs: 1_000,
      transactionCriticalMs: 2_000,
    };
    const s = (runningMs: number, lockWaitMs: number | null) => [
      session({ runningMs, lockWaitMs }),
    ];
    expect(queriesCheckFromSessions(s(99, null), limits).severity).toBe('ok');
    expect(queriesCheckFromSessions(s(150, null), limits).severity).toBe('warning');
    expect(queriesCheckFromSessions(s(200, null), limits).severity).toBe('critical');
    expect(queriesCheckFromSessions(s(500, 49), limits).severity).toBe('ok');
    expect(queriesCheckFromSessions(s(500, 60), limits).severity).toBe('warning');
    expect(queriesCheckFromSessions(s(500, 80), limits).severity).toBe('critical');
    const tx = (transactionMs: number) => [
      session({ state: 'idle-in-transaction', runningMs: null, transactionMs, holdsLocks: true }),
    ];
    expect(queriesCheckFromSessions(tx(999), limits).severity).toBe('ok');
    expect(queriesCheckFromSessions(tx(1_000), limits).severity).toBe('warning');
    expect(queriesCheckFromSessions(tx(2_000), limits).severity).toBe('critical');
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
    transactionWarnMs: 60_000,
    transactionCriticalMs: 120_000,
  };
  const zero = {
    activeWarnMs: 0,
    activeCriticalMs: 0,
    lockWarnMs: 0,
    lockCriticalMs: 0,
    transactionWarnMs: 0,
    transactionCriticalMs: 0,
  };
  /** Nothing of the statements' text or values is in what the phone would show. */
  function expectNoText(result: unknown): void {
    const shown = JSON.stringify(result);
    for (const piece of ['Jane', '555', '0142', 'HELDNOTE', 'pg_sleep', 'psql', 'pg_dump'])
      expect(shown).not.toContain(piece);
  }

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
    await (await client()).query('begin'); // a transaction holding nothing
    expect((await databaseQueriesCheck(db, zero)).severity).toBe('ok');
  });

  it('names an idle-in-transaction holder outside the hub, with its one waiter', async () => {
    const holder = await client('psql');
    const waiter = await client();
    await holder.query('begin');
    await holder.query(`update s0c_probe set note = '${PLANTED}' where id = 1`);
    const blocked = waiter.query(`update "s0c_probe" set note = '${PLANTED}' where id = 1`);
    try {
      await pause(400);
      const result = await databaseQueriesCheck(db, short);
      expectNoText(result);
      expect(result.severity).toBe('warning');
      expect(result.summary).toBe(
        'A database request (UPDATE s0c_probe) has been waiting 0 seconds for another to finish. It is held up by a database session doing nothing with a transaction open for 0 seconds (its last request: UPDATE s0c_probe). Orders may not save. Something outside the hub (a database tool or an update) is holding it; close that tool.',
      );
    } finally {
      await holder.query('rollback');
      await blocked;
    }
    expect((await databaseQueriesCheck(db, short)).severity).toBe('ok');
  });

  it('says to restart the hub when the holder is the hub', async () => {
    const holder = await client();
    const waiter = await client('psql');
    await holder.query('begin');
    await holder.query(`update s0c_probe set note = '${PLANTED}' where id = 1`);
    const blocked = waiter.query(`update s0c_probe set note = '${PLANTED}' where id = 1`);
    try {
      await pause(400);
      const result = await databaseQueriesCheck(db, short);
      expectNoText(result);
      expect(result.summary).toMatch(/It is held up by a database session doing nothing/);
      expect(result.summary).toMatch(/Restart the hub if it does not clear\.$/);
      expect(result.summary).not.toMatch(/outside the hub/);
    } finally {
      await holder.query('rollback');
      await blocked;
    }
  });

  it('reports a long open transaction holding locks with nobody waiting', async () => {
    const holder = await client('psql');
    await holder.query('begin');
    await holder.query(`update s0c_probe set note = '${PLANTED}' where id = 1`);
    try {
      await pause(300);
      const limits = { ...short, transactionWarnMs: 200 };
      const result = await databaseQueriesCheck(db, limits);
      expectNoText(result);
      expect(result.severity).toBe('warning');
      expect(result.summary).toBe(
        'There is a database session doing nothing with a transaction open for 0 seconds (its last request: UPDATE s0c_probe), holding locks. Orders may not save if they need what it holds. Something outside the hub (a database tool or an update) is holding it; close that tool.',
      );
      expect(
        (await databaseQueriesCheck(db, { ...limits, transactionCriticalMs: 200 })).severity,
      ).toBe('critical');
    } finally {
      await holder.query('rollback');
    }
    expect((await databaseQueriesCheck(db, { ...short, transactionWarnMs: 200 })).severity).toBe(
      'ok',
    );
  });

  it('ignores pg_dump-named sessions: a long transaction and a long request', async () => {
    const dump = await client('pg_dump');
    const dumping = await client('pg_dump');
    await dump.query('begin isolation level repeatable read');
    await dump.query(`select note, '${PLANTED}' from s0c_probe`);
    const slept = dumping.query(`select pg_sleep(1), '${PLANTED}'`);
    try {
      await pause(300);
      const result = await databaseQueriesCheck(db, zero);
      expectNoText(result);
      expect(result.severity).toBe('ok');
    } finally {
      await dump.query('rollback');
      await slept;
    }
  });

  it('sees a blocked update and a long request, never repeating the statement text', async () => {
    const holder = await client();
    const waiter = await client();
    const sleeper = await client('psql');
    const backup = await client('pg_dump');
    await holder.query('begin');
    await holder.query("update s0c_probe set note = 'HELDNOTE' where id = 1");
    const blocked = waiter.query(`update "s0c_probe" set note = '${PLANTED}' where id = 1`);
    const slept = sleeper.query(`select pg_sleep(2), '${PLANTED}'`);
    const dumped = backup.query('select pg_sleep(2)'); // the nightly backup: not counted
    try {
      await pause(400);
      const warn = await databaseQueriesCheck(db, short);
      const critical = await databaseQueriesCheck(db, { ...short, lockCriticalMs: 200 });
      for (const result of [warn, critical]) expectNoText(result);
      expect(warn.id).toBe('database-queries');
      expect(warn.severity).toBe('warning');
      expect(warn.summary).toBe(
        'A database request (UPDATE s0c_probe) has been waiting 0 seconds for another to finish. It is held up by a database session doing nothing with a transaction open for 0 seconds (its last request: UPDATE s0c_probe). A database request (SELECT) has been running for 0 seconds. Orders may not save. Something outside the hub (a database tool or an update) is holding it; close that tool. Restart the hub if it does not clear.',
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
