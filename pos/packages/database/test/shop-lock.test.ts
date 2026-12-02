import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Transaction } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { OutboxQueue } from '../src/outbox/queue';
import { StaffStore } from '../src/staff/store';
import type { Database } from '../src/schema';

/**
 * The shop-wide lock is the `locations` row, taken FOR NO KEY UPDATE. That still makes two
 * holders take turns, but unlike FOR UPDATE it does not conflict with the KEY SHARE lock that
 * every insert with a foreign key to locations takes (outbox_events, audit_logs, ...), so
 * unrelated writes do not queue behind whoever holds the shop lock.
 */
const base = testDatabaseBaseUrl();
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('shop lock mode in the stores', () => {
  it('no store locks the locations row FOR UPDATE', () => {
    const found: string[] = [];
    let noKey = 0;
    for (const file of sourceFiles(SRC)) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        const mode = /\.(forUpdate|forNoKeyUpdate)\(\)/.exec(line)?.[1];
        if (!mode) return;
        // The table is the nearest selectFrom above the lock.
        for (let j = i; j >= Math.max(0, i - 15); j--) {
          const table = /selectFrom\(['"]([a-z_]+)/.exec(lines[j] ?? '')?.[1];
          if (!table) continue;
          if (table === 'locations') {
            if (mode === 'forUpdate') found.push(`${path.relative(SRC, file)}:${i + 1}`);
            else noKey++;
          }
          break;
        }
      });
    }
    expect(found).toEqual([]);
    expect(noKey).toBeGreaterThanOrEqual(23);
  });
});

describe.skipIf(!base)('shop lock against PostgreSQL', () => {
  let db: Db;
  let location: string;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_shop_lock'),
      max: 4,
    });
    await resetAndMigrate(db);
    location = systemIdGen.next();
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings)
      VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** Run `lock` in its own transaction and keep it open until the returned release. */
  async function hold(lock: (trx: Transaction<Database>) => Promise<unknown>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const done = db.transaction().execute(async (trx) => {
      await lock(trx);
      held();
      await released;
    });
    await isHeld;
    return async () => {
      release();
      await done;
    };
  }
  const shopLock = (mode: 'forUpdate' | 'forNoKeyUpdate') => (trx: Transaction<Database>) =>
    trx.selectFrom('locations').select('id').where('id', '=', location)[mode]().execute();

  /** An unrelated write: an outbox insert, which KEY SHARE locks the location for its FK. */
  const insertOutbox = () =>
    db.transaction().execute(async (trx) => {
      await sql`SET LOCAL lock_timeout = '500ms'`.execute(trx);
      await OutboxQueue.enqueue(trx, {
        id: systemIdGen.next(),
        locationId: location,
        topic: `test.${location}`,
        eventType: 'test.lock',
        payload: {},
      });
    });

  it('an insert referencing the location completes while the shop lock is held', async () => {
    const release = await hold(shopLock('forNoKeyUpdate'));
    try {
      await expect(insertOutbox()).resolves.toBeUndefined();
    } finally {
      await release();
    }
  });

  it('an insert referencing the location completes while a store helper holds the lock', async () => {
    const staff = new StaffStore(db);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const done = staff.withOwnerLock(location, async () => {
      held();
      await released;
    });
    await isHeld;
    try {
      await expect(insertOutbox()).resolves.toBeUndefined();
    } finally {
      release();
      await done;
    }
  });

  it('control: under the old FOR UPDATE the same insert times out waiting', async () => {
    const release = await hold(shopLock('forUpdate'));
    try {
      await expect(insertOutbox()).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await release();
    }
  });

  it('two holders of the shop lock still exclude each other', async () => {
    const release = await hold(shopLock('forNoKeyUpdate'));
    try {
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`SET LOCAL lock_timeout = '300ms'`.execute(trx);
          await shopLock('forNoKeyUpdate')(trx);
        }),
      ).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await release();
    }
    // Once released, the second holder gets it.
    await db.transaction().execute(async (trx) => {
      await sql`SET LOCAL lock_timeout = '300ms'`.execute(trx);
      await shopLock('forNoKeyUpdate')(trx);
    });
  });

  it('a settings update on the location still waits for the holder (it takes the same lock)', async () => {
    const release = await hold(shopLock('forNoKeyUpdate'));
    try {
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`SET LOCAL lock_timeout = '300ms'`.execute(trx);
          await trx
            .updateTable('locations')
            .set({ settings: '{}' })
            .where('id', '=', location)
            .execute();
        }),
      ).rejects.toMatchObject({ code: '55P03' });
    } finally {
      await release();
    }
  });
});
