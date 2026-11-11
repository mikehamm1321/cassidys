import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot, QuoteOk } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { AiOrderRequestStore } from '../src/integrations/ai-orders';
import { IntegrationKeyStore } from '../src/integrations/keys';
import {
  AiTranscriptCallerGoneError,
  AiTranscriptOwnerOnlyError,
  AiTranscriptStore,
} from '../src/integrations/ai-transcripts';

/**
 * M7-T11: the transcript store. Settings default to off and every change is audited; one
 * transcript per AI order; the sweep deletes on day N+1 (and at once when retention is
 * shortened); clearing the caller's details (erasure, the caller sweep) takes the transcript.
 */
const base = testDatabaseBaseUrl();
const DAY = 86_400_000;

describe.skipIf(!base)('AI transcript store (M7-T11)', () => {
  let db: Db, store: AiTranscriptStore, menuVersionId: string, keyId: string;
  const clock = fakeClock('2026-11-10T19:00:00Z');
  const location = systemIdGen.next();
  const actor = { deviceId: 'integration:x', employeeId: null };

  const quote = (): QuoteOk => ({
    ok: true,
    menuVersionId,
    lines: [],
    adjustments: [],
    fees: [],
    taxes: [],
    subtotalCents: 0,
    discountCents: 0,
    feeCents: 0,
    taxCents: 0,
    totalCents: 0,
    explanation: [],
    complimentary: [],
    suggestions: [],
    warnings: [],
  });

  /** An AI order with its request row, as the AI order route leaves them. */
  async function aiOrder(callId: string): Promise<string> {
    const id = systemIdGen.next();
    const at = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'AI_PHONE',
      fulfillment: { type: 'PICKUP' },
      fulfillmentStatus: 'DRAFT',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: null,
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId,
      pricedAt: at,
      submittedAt: null,
      quote: quote(),
      createdBy: actor,
      createdAt: at,
      updatedAt: at,
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: 'AI_PHONE',
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    await new AiOrderRequestStore(db).record(
      location,
      {
        orderId: id,
        keyId,
        externalOrderId: callId,
        requestHash: 'a'.repeat(64),
        callerName: 'Dana',
        callerPhone: '+18315550100',
      },
      clock.now(),
    );
    return id;
  }
  const write = (orderId: string, text = 'Two large please') => ({
    orderId,
    lines: [{ speaker: 'CALLER' as const, text }],
    contentHash: 'b'.repeat(64),
    removed: { CARD: 0, PHONE: 0, EMAIL: 0, ADDRESS: 0, NUMBER: 0 },
  });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_db_ai_transcripts'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},'ai_t','AI','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuVersionId = (await menus.publish(location)).id;
    keyId = (
      await new IntegrationKeyStore(db).create({
        id: systemIdGen.next(),
        locationId: location,
        name: 'Agent',
        scope: 'ai-orders',
        now: clock.now(),
      })
    ).row.id;
    store = new AiTranscriptStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  it('is off by default with 30 days, and a change goes on the audit log once', async () => {
    expect(await store.settings(location)).toEqual({ enabled: false, retentionDays: 30 });
    const employee = systemIdGen.next();
    const change = () =>
      store.saveSettings(
        location,
        { enabled: true, retentionDays: 14 },
        { auditId: systemIdGen.next(), employeeId: employee, deviceId: null, requestId: 'r1' },
        clock.now(),
        { owner: true },
      );
    expect(await change()).toEqual({ enabled: true, retentionDays: 14 });
    await change(); // the same again changes nothing and logs nothing
    expect(await store.settings(location)).toEqual({ enabled: true, retentionDays: 14 });
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'actor_employee_id', 'details'])
      .where('action', '=', 'AI_TRANSCRIPT_SETTINGS_CHANGED')
      .execute();
    expect(audit).toEqual([
      {
        action: 'AI_TRANSCRIPT_SETTINGS_CHANGED',
        actor_employee_id: employee,
        details: {
          before: { enabled: false, retentionDays: 30 },
          after: { enabled: true, retentionDays: 14 },
        },
      },
    ]);
    // Out-of-range or unreadable settings read as off.
    await sql`UPDATE locations SET settings = settings || '{"aiTranscripts":{"enabled":true,"retentionDays":900}}'::jsonb WHERE id = ${location}`.execute(
      db,
    );
    expect(await store.settings(location)).toEqual({ enabled: false, retentionDays: 30 });
    await sql`UPDATE locations SET settings = settings || '{"aiTranscripts":{"enabled":true,"retentionDays":30}}'::jsonb WHERE id = ${location}`.execute(
      db,
    );
  });

  it('keeps one transcript per order: a second write keeps the first', async () => {
    const order = await aiOrder('call-db-1');
    const first = await store.store(location, write(order), clock.now(), 30);
    expect(first.created).toBe(true);
    expect(first.row.deleteAfter.getTime() - first.row.storedAt.getTime()).toBe(30 * DAY);
    const second = await store.store(location, write(order, 'something else'), clock.now(), 30);
    expect(second.created).toBe(false);
    expect(second.row.lines).toEqual([{ speaker: 'CALLER', text: 'Two large please' }]);
    expect(await store.get(systemIdGen.next(), order)).toBeUndefined();
  });

  it('deletes a transcript on day N+1, not on day N', async () => {
    const order = await aiOrder('call-db-2');
    const stored = clock.now();
    await store.store(location, write(order), stored, 30);
    expect(await store.sweep(new Date(stored.getTime() + 30 * DAY))).toBe(0);
    expect(await store.get(location, order)).toBeDefined();
    expect(await store.sweep(new Date(stored.getTime() + 31 * DAY))).toBeGreaterThanOrEqual(1);
    expect(await store.get(location, order)).toBeUndefined();
  });

  it('applies a shortened retention to transcripts already kept', async () => {
    const order = await aiOrder('call-db-3');
    const stored = clock.now();
    await store.store(location, write(order), stored, 30);
    await sql`UPDATE locations SET settings = settings || '{"aiTranscripts":{"enabled":true,"retentionDays":7}}'::jsonb WHERE id = ${location}`.execute(
      db,
    );
    expect(await store.sweep(new Date(stored.getTime() + 7 * DAY))).toBe(0);
    await store.sweep(new Date(stored.getTime() + 8 * DAY));
    expect(await store.get(location, order)).toBeUndefined();
    await sql`UPDATE locations SET settings = settings || '{"aiTranscripts":{"enabled":true,"retentionDays":30}}'::jsonb WHERE id = ${location}`.execute(
      db,
    );
  });

  it('deletes the transcript when the caller details are cleared (erasure or the caller sweep)', async () => {
    const order = await aiOrder('call-db-4');
    const kept = await aiOrder('call-db-5');
    await store.store(location, write(order), clock.now(), 30);
    await store.store(location, write(kept), clock.now(), 30);
    // Only the name: the number is still there, so the transcript stays.
    await db
      .updateTable('ai_order_requests')
      .set({ caller_name: null })
      .where('order_id', '=', order)
      .execute();
    expect(await store.get(location, order)).toBeDefined();
    await db
      .updateTable('ai_order_requests')
      .set({ caller_phone: null })
      .where('order_id', '=', order)
      .execute();
    expect(await store.get(location, order)).toBeUndefined();
    expect(await store.get(location, kept)).toBeDefined();
    // A late write for the cleared caller is refused and stores nothing (it would outlive
    // the erasure: the trigger only fires on the clearing itself).
    await expect(store.store(location, write(order), clock.now(), 30)).rejects.toBeInstanceOf(
      AiTranscriptCallerGoneError,
    );
    expect(await store.get(location, order)).toBeUndefined();
    // Not for an order that is not an AI order either.
    await expect(
      store.store(location, write(systemIdGen.next()), clock.now(), 30),
    ).rejects.toBeInstanceOf(AiTranscriptCallerGoneError);
  });

  it('decides who may switch transcripts on against the locked row, not a stale read', async () => {
    const set = (value: { enabled: boolean; retentionDays: number }, owner: boolean) =>
      store.saveSettings(
        location,
        value,
        {
          auditId: systemIdGen.next(),
          employeeId: systemIdGen.next(),
          deviceId: null,
          requestId: 'r-s3',
        },
        clock.now(),
        { owner },
      );
    const put = (value: unknown) =>
      sql`UPDATE locations SET settings = settings || ${JSON.stringify({ aiTranscripts: value })}::jsonb WHERE id = ${location}`.execute(
        db,
      );
    // Off: a non-owner saving "on" (say from a screen loaded while it was on) is refused.
    await put({ enabled: false, retentionDays: 30 });
    await expect(set({ enabled: true, retentionDays: 30 }, false)).rejects.toBeInstanceOf(
      AiTranscriptOwnerOnlyError,
    );
    expect(await store.settings(location)).toEqual({ enabled: false, retentionDays: 30 });
    // On with 30 days: the same days or fewer is allowed, more is refused.
    await put({ enabled: true, retentionDays: 30 });
    expect(await set({ enabled: true, retentionDays: 30 }, false)).toEqual({
      enabled: true,
      retentionDays: 30,
    });
    await expect(set({ enabled: true, retentionDays: 60 }, false)).rejects.toBeInstanceOf(
      AiTranscriptOwnerOnlyError,
    );
    expect(await set({ enabled: true, retentionDays: 14 }, false)).toEqual({
      enabled: true,
      retentionDays: 14,
    });
    // Switching off while asking for a longer retention is refused too: the longer period
    // would wait for the day the owner switches transcripts on.
    await expect(set({ enabled: false, retentionDays: 60 }, false)).rejects.toBeInstanceOf(
      AiTranscriptOwnerOnlyError,
    );
    // An unreadable stored value counts as off.
    await put({ enabled: 'yes', retentionDays: 30 });
    await expect(set({ enabled: true, retentionDays: 30 }, false)).rejects.toBeInstanceOf(
      AiTranscriptOwnerOnlyError,
    );
    // Switching off is always allowed; the owner may do anything.
    await put({ enabled: true, retentionDays: 30 });
    expect(await set({ enabled: false, retentionDays: 30 }, false)).toEqual({
      enabled: false,
      retentionDays: 30,
    });
    expect(await set({ enabled: true, retentionDays: 90 }, true)).toEqual({
      enabled: true,
      retentionDays: 90,
    });
    await put({ enabled: true, retentionDays: 30 });
  });

  it('a manager`s save waits for the owner`s uncommitted "off" and cannot switch it back on', async () => {
    const put = (value: unknown) =>
      sql`UPDATE locations SET settings = settings || ${JSON.stringify({ aiTranscripts: value })}::jsonb WHERE id = ${location}`.execute(
        db,
      );
    await put({ enabled: true, retentionDays: 30 });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // The owner's "off" is written but not committed: it holds the location row.
    const owner = db.transaction().execute(async (trx) => {
      await sql`UPDATE locations SET settings = settings || ${JSON.stringify({ aiTranscripts: { enabled: false, retentionDays: 30 } })}::jsonb WHERE id = ${location}`.execute(
        trx,
      );
      locked();
      await released;
    });
    await isLocked;
    const progress = { settled: false };
    // A manager's screen, loaded while on, shortens the retention (allowed while on).
    const manager = store
      .saveSettings(
        location,
        { enabled: true, retentionDays: 14 },
        {
          auditId: systemIdGen.next(),
          employeeId: systemIdGen.next(),
          deviceId: null,
          requestId: 'r-race',
        },
        clock.now(),
        { owner: false },
      )
      .then(
        () => 'saved',
        (error: unknown) => error,
      )
      .finally(() => {
        progress.settled = true;
      });
    // Wait until the manager's save waits on the row.
    for (let i = 0; i < 300 && !progress.settled; i += 1) {
      const waiting = await sql<{ n: string }>`
        select count(*)::text as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(db);
      if (Number(waiting.rows[0]?.n) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    release();
    await owner;
    // Read under the lock, the manager sees transcripts off: switching on is the owner's.
    expect(await manager).toBeInstanceOf(AiTranscriptOwnerOnlyError);
    expect(await store.settings(location)).toEqual({ enabled: false, retentionDays: 30 });
    await put({ enabled: true, retentionDays: 30 });
  });
});
