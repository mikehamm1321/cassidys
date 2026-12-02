import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { CallerIdStore, CallerIdConflictError } from '../src/customers/caller-id';
import { OutboxQueue } from '../src/outbox/queue';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('durable incoming caller ID', () => {
  let db: Db, url: string, store: CallerIdStore;
  const clock = fakeClock('2026-11-08T20:00:00Z');
  const location = systemIdGen.next(),
    other = systemIdGen.next();
  const input = {
    externalId: 'synthetic-1',
    lineLabel: 'Line 1',
    occurredAt: '2026-11-08T20:00:00Z',
    caller: { kind: 'NUMBER' as const, phone: '+18315550188' },
  };
  const actor = { deviceId: 'synthetic-bridge', employeeId: null };
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_caller_id');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    for (const id of [location, other])
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${id},${id},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
    store = new CallerIdStore(db, clock, systemIdGen);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('deduplicates simultaneous source retries and atomically enqueues only an opaque call ID', async () => {
    const [first, repeated] = await Promise.all([
      store.receive(location, input, actor),
      store.receive(location, input, actor),
    ]);
    expect(repeated).toEqual(first);
    const outbox = await db
      .selectFrom('outbox_events')
      .select(['payload', 'topic'])
      .where('event_type', '=', 'caller-id.received')
      .execute();
    expect(outbox).toEqual([{ payload: { callId: first.id }, topic: `calls.${location}` }]);
    expect(JSON.stringify(outbox)).not.toContain('18315550188');
    await expect(
      store.receive(location, { ...input, caller: { kind: 'WITHHELD' } }, actor),
    ).rejects.toBeInstanceOf(CallerIdConflictError);
    expect((await store.recent(location)).calls).toHaveLength(1);
    expect((await store.recent(other)).calls).toEqual([]);
    expect(await store.get(other, first.id)).toBeUndefined();
    const restarted = createDb({ connectionString: url });
    try {
      expect(
        await new CallerIdStore(restarted, clock, systemIdGen).get(location, first.id),
      ).toEqual(first);
    } finally {
      await restarted.destroy();
    }
  });
  it('keeps withheld calls distinct, hides expired alerts and refuses implausible future timestamps', async () => {
    const withheld = await store.receive(
      location,
      { ...input, externalId: 'withheld', caller: { kind: 'WITHHELD' } },
      actor,
    );
    expect(withheld.caller).toEqual({ kind: 'WITHHELD' });
    await store.receive(
      location,
      { ...input, externalId: 'old', occurredAt: '2026-11-08T19:50:00Z' },
      actor,
    );
    expect((await store.recent(location)).calls.map((call) => call.externalId)).not.toContain(
      'old',
    );
    clock.advance(300_001);
    expect((await store.recent(location)).calls).toEqual([]);
    expect(await store.get(location, withheld.id)).toBeDefined();
    await expect(
      store.receive(
        location,
        { ...input, externalId: 'future', occurredAt: '2026-11-09T20:00:00Z' },
        actor,
      ),
    ).rejects.toThrow('future');
  });
  it('rolls back the inbox when notification persistence fails, then permits a retry', async () => {
    const event = { ...input, externalId: 'rollback', occurredAt: clock.now().toISOString() };
    const fail = vi
      .spyOn(OutboxQueue, 'enqueue')
      .mockRejectedValueOnce(new Error('Synthetic outage'));
    try {
      await expect(store.receive(location, event, actor)).rejects.toThrow('Synthetic outage');
      expect(
        await db
          .selectFrom('incoming_calls')
          .select('id')
          .where('external_id', '=', 'rollback')
          .execute(),
      ).toEqual([]);
    } finally {
      fail.mockRestore();
    }
    expect((await store.receive(location, event, actor)).externalId).toBe('rollback');
  });
  it('bounds recent recovery with explicit truncation', async () => {
    for (let index = 0; index < 21; index++) {
      await store.receive(
        other,
        { ...input, externalId: `bounded-${index}`, occurredAt: clock.now().toISOString() },
        actor,
      );
    }
    const result = await store.recent(other);
    expect(result.calls).toHaveLength(20);
    expect(result.truncated).toBe(true);
    expect(new Set(result.calls.map((call) => call.id)).size).toBe(20);
  });
});
