import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, HUB_SENSITIVE_LOG_KEYS, resetAndMigrate, type Db } from '@cassidys/database';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { loadConfig } from '../src/config';
import { REDACT_PATHS } from '../src/logging';
import { runOutboxRetention } from '../src/outbox/retention';

/** Backlog 4: the hub's outbox retention setting and its one log line a run. */
describe('OUTBOX_RETENTION_DAYS', () => {
  const base = { NODE_ENV: 'test', LOCATION_ID: 'loc_retention' } as const;
  it('is off unless set, and on only from 7 days', () => {
    expect(loadConfig({ ...base }).OUTBOX_RETENTION_DAYS).toBe(0);
    expect(loadConfig({ ...base, OUTBOX_RETENTION_DAYS: '0' }).OUTBOX_RETENTION_DAYS).toBe(0);
    expect(loadConfig({ ...base, OUTBOX_RETENTION_DAYS: '7' }).OUTBOX_RETENTION_DAYS).toBe(7);
    expect(loadConfig({ ...base, OUTBOX_RETENTION_DAYS: '90' }).OUTBOX_RETENTION_DAYS).toBe(90);
    for (const bad of ['1', '6', '-7', '7.5', 'soon', '4000'])
      expect(() => loadConfig({ ...base, OUTBOX_RETENTION_DAYS: bad })).toThrow();
  });
});

describe('worker service log redaction', () => {
  it("is built from the same key list as the hub's", () => {
    // The hub censors each key at the top and three levels down; the list is shared.
    const keys = REDACT_PATHS.filter((p) => !p.includes('.') && !p.includes('['));
    expect([...keys].sort()).toEqual([...HUB_SENSITIVE_LOG_KEYS].sort());
  });

  it('is one list, not two kept alike: the hub`s logging names no key of its own', () => {
    // Quality review 2026-11-15: logging.ts held a copy, and only the test above tied them.
    const source = readFileSync(new URL('../src/logging.ts', import.meta.url), 'utf8');
    expect(source).toContain('HUB_SENSITIVE_LOG_KEYS');
    for (const key of HUB_SENSITIVE_LOG_KEYS)
      expect(source, key).not.toMatch(new RegExp(`['"]${key}['"]`));
  });
});

const baseUrl = testDatabaseBaseUrl();
describe.skipIf(baseUrl === undefined)('outbox retention run (hub)', () => {
  let db: Db;
  const locationId = '00000000-0000-7000-8000-00000000a0e4';
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(baseUrl ?? '', 'cassidys_test_api_retention'),
      max: 2,
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'loc_retention',
        name: 'Retention Test',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  function recorder() {
    const lines: { level: string; obj: Record<string, unknown>; msg: string }[] = [];
    return {
      lines,
      log: {
        info: (obj: object, msg: string) =>
          lines.push({ level: 'info', obj: obj as Record<string, unknown>, msg }),
        error: (obj: object, msg: string) =>
          lines.push({ level: 'error', obj: obj as Record<string, unknown>, msg }),
      },
    };
  }

  it('off: no query and no line; on: one line of counts only', async () => {
    const clock = fakeClock('2026-11-15T19:00:00.000Z');
    const old = new Date('2026-09-01T00:00:00.000Z');
    await db
      .insertInto('outbox_events')
      .values(
        [0, 1, 2].map((i) => ({
          id: `00000000-0000-7000-8000-0000000000e${String(i)}`,
          location_id: locationId,
          topic: `orders.${locationId}`,
          event_type: 'OrderUpdated',
          payload: JSON.stringify({ i }),
          created_at: old,
          available_at: old,
          published_at: old,
        })),
      )
      .execute();
    const off = recorder();
    expect(await runOutboxRetention(db, { clock, retentionDays: 0, log: off.log })).toBe(undefined);
    expect(off.lines).toEqual([]);
    expect(await db.selectFrom('outbox_events').select('id').execute()).toHaveLength(3);

    const on = recorder();
    await runOutboxRetention(db, { clock, retentionDays: 30, log: on.log });
    expect(on.lines).toEqual([
      {
        level: 'info',
        msg: 'outbox retention',
        obj: { days: 30, deleted: 3, scanned: 3, batches: 1, finished: true },
      },
    ]);
    expect(await db.selectFrom('outbox_events').select('id').execute()).toHaveLength(0);
  });

  it('a failed run is logged once and does not throw', async () => {
    const broken = createDb({ connectionString: 'postgres://nobody@127.0.0.1:1/none', max: 1 });
    const r = recorder();
    try {
      await expect(
        runOutboxRetention(broken, { clock: fakeClock(), retentionDays: 30, log: r.log }),
      ).resolves.toBe(undefined);
    } finally {
      await broken.destroy();
    }
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ level: 'error', msg: 'outbox retention failed' });
  });
});
