import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EnqueueCustomerMessage } from '@cassidys/contracts';
import { createDb, CustomerMessageStore, resetAndMigrate, sql, type Db } from '@cassidys/database';
import { systemIdGen, type MessageProvider, type MessageSendResult } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import {
  CustomerMessages,
  CustomerMessageSender,
  FakeMessageProvider,
  type MessageLog,
} from '../src/messages/index';

/**
 * M8-T07 order texts: the enqueue rules (consent, off by default, no provider, US numbers),
 * one row per order and kind under concurrency, and the sender on a fake clock: success,
 * backoff, expiry, a crash between send and mark, two senders at once, timeouts. Every log
 * line is captured: none may hold the phone number or the text.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer messages: queue and sender (M8-T07)', () => {
  let db: Db;
  const clock = fakeClock('2026-11-10T20:00:00.000Z');
  const locationId = systemIdGen.next();
  const PHONE = '+18315550147';
  const BODY = "Cassidy's Pizza: order #41 is in. Pay $18.42 at pickup.";
  const logged: unknown[] = [];
  const log: MessageLog = {
    info: (details, message) => logged.push({ level: 'info', details, message }),
    warn: (details, message) => logged.push({ level: 'warn', details, message }),
    error: (details, message) => logged.push({ level: 'error', details, message }),
  };

  const input = (over: Partial<EnqueueCustomerMessage> = {}): EnqueueCustomerMessage => ({
    locationId,
    orderId: systemIdGen.next(),
    optIn: true,
    phone: PHONE,
    shop: { name: "Cassidy's Pizza", phone: '+18315550100' },
    content: { kind: 'ACCEPTED_PICKUP', displayNumber: 41, totalCents: 1842, paid: false },
    ...over,
  });
  const setting = (value: unknown) =>
    sql`UPDATE locations SET settings = settings || ${JSON.stringify({ customerMessages: value })}::jsonb
        WHERE id = ${locationId}`.execute(db);
  const rowsFor = (orderId: string) =>
    db.selectFrom('customer_messages').selectAll().where('order_id', '=', orderId).execute();
  const sender = (
    provider: MessageProvider,
    workerId = 'hub-a',
    over: { sendTimeoutMs?: number; lockTimeoutMs?: number; batchSize?: number } = {},
  ) =>
    new CustomerMessageSender({
      store: new CustomerMessageStore(db),
      provider,
      clock,
      workerId,
      log,
      ...over,
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_messages'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'messages_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
  });
  beforeEach(async () => {
    await db.deleteFrom('customer_messages').execute();
    await setting({ enabled: true });
  });
  afterAll(async () => {
    // Nothing any test logged holds the number or the text (or any part of the body).
    const text = JSON.stringify(logged);
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of [PHONE, PHONE.slice(2), '555', BODY, 'Pay $', '#41', 'Pizza'])
      expect(text).not.toContain(secret);
    await db.destroy();
  });

  describe('enqueue', () => {
    const messages = (provider: MessageProvider | null = new FakeMessageProvider()) =>
      new CustomerMessages({ db, clock, ids: systemIdGen, provider });

    it('writes nothing without the opt-in, a provider, the switch, or a US number', async () => {
      const cases: [EnqueueCustomerMessage, MessageProvider | null, string][] = [
        [input({ optIn: false }), new FakeMessageProvider(), 'NO_OPT_IN'],
        [input(), null, 'NO_PROVIDER'],
        [input({ phone: '8315550147' }), new FakeMessageProvider(), 'PHONE_NOT_US_E164'],
        [input({ phone: '+441632960961' }), new FakeMessageProvider(), 'PHONE_NOT_US_E164'],
      ];
      for (const [request, provider, reason] of cases) {
        expect(await messages(provider).enqueue(request)).toEqual({ outcome: 'SKIPPED', reason });
        expect(await rowsFor(request.orderId)).toEqual([]);
      }
      for (const off of [{ enabled: false }, 'yes', null]) {
        await setting(off);
        const request = input();
        expect(await messages().enqueue(request)).toEqual({
          outcome: 'SKIPPED',
          reason: 'SWITCHED_OFF',
        });
        expect(await rowsFor(request.orderId)).toEqual([]);
      }
      // Never saved at all: off.
      await sql`UPDATE locations SET settings = settings - 'customerMessages' WHERE id = ${locationId}`.execute(
        db,
      );
      expect((await messages().enqueue(input())).outcome).toBe('SKIPPED');
    });

    it('queues the rendered text with the opt-in recorded', async () => {
      const request = input();
      const result = await messages().enqueue(request);
      expect(result.outcome).toBe('QUEUED');
      const [row] = await rowsFor(request.orderId);
      expect(row).toMatchObject({
        phone: PHONE,
        body: BODY,
        opt_in: true,
        status: 'QUEUED',
        attempts: 0,
        kind: 'ACCEPTED_PICKUP',
      });
      expect(row?.expires_at.getTime()).toBe(clock.nowMs() + 15 * 60_000);
    });

    it('two enqueues at once leave one row per order and kind', async () => {
      const request = input();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => messages().enqueue(request)),
      );
      expect(results.filter((r) => r.outcome === 'QUEUED')).toHaveLength(1);
      expect(results.filter((r) => r.outcome === 'ALREADY_QUEUED')).toHaveLength(4);
      expect(new Set(results.map((r) => ('id' in r ? r.id : null))).size).toBe(1);
      expect(await rowsFor(request.orderId)).toHaveLength(1);
      // Another kind for the same order is its own row.
      expect(
        (await messages().enqueue({ ...request, content: { kind: 'NOT_TAKEN' } })).outcome,
      ).toBe('QUEUED');
      expect(await rowsFor(request.orderId)).toHaveLength(2);
    });

    it('can join the caller’s transaction: a rolled-back write leaves no message', async () => {
      const request = input();
      await expect(
        db.transaction().execute(async (trx) => {
          await messages().enqueue(request, trx);
          throw new Error('the order write failed');
        }),
      ).rejects.toThrow('the order write failed');
      expect(await rowsFor(request.orderId)).toEqual([]);
    });
  });

  describe('sender', () => {
    const queue = async (provider: MessageProvider, over: Partial<EnqueueCustomerMessage> = {}) => {
      const result = await new CustomerMessages({ db, clock, ids: systemIdGen, provider }).enqueue(
        input(over),
      );
      if (result.outcome !== 'QUEUED') throw new Error(`not queued: ${result.outcome}`);
      return result.id;
    };
    const stored = (id: string) => new CustomerMessageStore(db).get(id);

    it('sends with the row id as the key and marks it sent', async () => {
      const provider = new FakeMessageProvider();
      const id = await queue(provider);
      const pass = await sender(provider).runOnce();
      expect(pass).toMatchObject({ claimed: 1, sent: 1 });
      expect(provider.calls).toEqual([{ to: PHONE, body: BODY, idempotencyKey: id }]);
      expect(await stored(id)).toMatchObject({
        status: 'SENT',
        attempts: 1,
        providerMessageId: 'fake-1',
        errorCode: null,
      });
      expect((await sender(provider).runOnce()).claimed).toBe(0);
    });

    it('backs off 5 s, 15 s, 45 s after failures, then sends', async () => {
      const provider = new FakeMessageProvider().failNext('CARRIER_BUSY', {
        retryable: true,
        times: 3,
      });
      const id = await queue(provider);
      const s = sender(provider);
      for (const wait of [5_000, 15_000, 45_000]) {
        expect((await s.runOnce()).retried).toBe(1);
        expect(await stored(id)).toMatchObject({ status: 'QUEUED', errorCode: 'CARRIER_BUSY' });
        expect((await stored(id))?.nextTryAt.getTime()).toBe(clock.nowMs() + wait);
        clock.advance(wait - 1);
        expect((await s.runOnce()).claimed).toBe(0);
        clock.advance(1);
      }
      expect((await s.runOnce()).sent).toBe(1);
      expect(await stored(id)).toMatchObject({ status: 'SENT', attempts: 4, errorCode: null });
      expect(provider.calls.map((c) => c.idempotencyKey)).toEqual([id, id, id, id]);
    });

    it('a refusal for good is FAILED and never tried again', async () => {
      const provider = new FakeMessageProvider().failNext('NOT_A_MOBILE', { retryable: false });
      const id = await queue(provider);
      expect((await sender(provider).runOnce()).failed).toBe(1);
      expect(await stored(id)).toMatchObject({ status: 'FAILED', errorCode: 'NOT_A_MOBILE' });
      clock.advanceMinutes(1);
      expect((await sender(provider).runOnce()).claimed).toBe(0);
    });

    it('expires at 15 minutes: never sent late', async () => {
      const provider = new FakeMessageProvider();
      const idle = await queue(provider);
      clock.advance(15 * 60_000);
      const pass = await sender(provider).runOnce();
      expect(pass).toMatchObject({ claimed: 0, expired: 1 });
      expect((await stored(idle))?.status).toBe('EXPIRED');
      expect(provider.calls).toEqual([]);

      // Failing the whole time: tried on the schedule, then EXPIRED within the 15 minutes.
      const failing = new FakeMessageProvider().failNext('CARRIER_BUSY', {
        retryable: true,
        times: 1000,
      });
      const id = await queue(failing);
      const queuedAt = clock.nowMs();
      const s = sender(failing);
      for (let i = 0; i < 100; i++) {
        await s.runOnce();
        const row = await stored(id);
        if (row?.status !== 'QUEUED') break;
        clock.set(row.nextTryAt);
      }
      expect((await stored(id))?.status).toBe('EXPIRED');
      // Tries at 0, 5, 20, 65 s, then each minute to 845 s: 17; the next would be after 900 s.
      expect(failing.calls.length).toBe(17);
      expect(clock.nowMs() - queuedAt).toBeLessThan(15 * 60_000);
    });

    it('a crash between send and mark sends again with the same key, delivered once', async () => {
      const provider = new FakeMessageProvider();
      const id = await queue(provider);
      // The crashed process: claimed, sent, died before marking.
      const store = new CustomerMessageStore(db);
      const [claim] = await store.claimDue({
        workerId: 'crashed',
        now: clock.now(),
        batchSize: 10,
        lockTimeoutMs: 120_000,
      });
      if (!claim) throw new Error('no claim');
      await provider.send({ to: claim.phone, body: claim.body, idempotencyKey: claim.id });
      // Before the claim times out nobody touches it.
      clock.advance(119_000);
      expect((await sender(provider).runOnce()).claimed).toBe(0);
      clock.advance(1_001);
      expect((await sender(provider).runOnce()).sent).toBe(1);
      expect(provider.calls.map((c) => c.idempotencyKey)).toEqual([id, id]);
      expect(provider.delivered.size).toBe(1);
      expect(await stored(id)).toMatchObject({
        status: 'SENT',
        attempts: 2,
        providerMessageId: 'fake-1',
      });
      // The crashed process coming back late changes nothing.
      expect(await store.markSent(claim, { now: clock.now(), providerMessageId: 'late' })).toBe(
        false,
      );
    });

    it('two senders at once (two hubs) send each row once', async () => {
      const fake = new FakeMessageProvider();
      // Every send takes a moment, so the two passes overlap.
      const slow: MessageProvider = {
        async send(message): Promise<MessageSendResult> {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return fake.send(message);
        },
      };
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) ids.push(await queue(slow));
      const a = sender(slow, 'hub-a', { batchSize: 2 }),
        b = sender(slow, 'hub-b', { batchSize: 2 });
      // Small batches, so both senders keep claiming while the other is sending.
      for (let round = 0; round < 3; round++) await Promise.all([a.runOnce(), b.runOnce()]);
      expect(fake.calls).toHaveLength(8);
      expect(new Set(fake.calls.map((c) => c.idempotencyKey))).toEqual(new Set(ids));
      for (const id of ids) expect((await stored(id))?.status).toBe('SENT');
    });

    it('a send that never answers times out and is tried again with the same key', async () => {
      const provider = new FakeMessageProvider().hangNext();
      const id = await queue(provider);
      const s = sender(provider, 'hub-a', { sendTimeoutMs: 30, lockTimeoutMs: 1_000 });
      expect((await s.runOnce()).retried).toBe(1);
      expect(await stored(id)).toMatchObject({ status: 'QUEUED', errorCode: 'TIMEOUT' });
      clock.advance(5_000);
      expect((await s.runOnce()).sent).toBe(1);
      expect(provider.calls.map((c) => c.idempotencyKey)).toEqual([id, id]);
    });

    it('a provider that throws text holding the number stores and logs only a code', async () => {
      const provider = new FakeMessageProvider().throwNext();
      const id = await queue(provider);
      expect((await sender(provider).runOnce()).retried).toBe(1);
      expect(await stored(id)).toMatchObject({ status: 'QUEUED', errorCode: 'PROVIDER_ERROR' });
      expect(JSON.stringify(logged)).not.toContain(PHONE);
    });

    it('a sender started and stopped leaves nothing running', async () => {
      const provider = new FakeMessageProvider();
      const id = await queue(provider);
      const s = new CustomerMessageSender({
        store: new CustomerMessageStore(db),
        provider,
        clock,
        workerId: 'hub-loop',
        log,
        pollMs: 5,
      });
      const running = s.start();
      for (let i = 0; i < 200 && (await stored(id))?.status !== 'SENT'; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      await s.stop();
      await running;
      expect((await stored(id))?.status).toBe('SENT');
    });

    it('refuses a claim shorter than a send', () => {
      expect(() =>
        sender(new FakeMessageProvider(), 'x', { sendTimeoutMs: 1_000, lockTimeoutMs: 1_000 }),
      ).toThrow();
    });
  });
});
