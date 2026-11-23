import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
import { TwilioMessageProvider } from '../src/messages/twilio-provider';

/**
 * M8-T07 order texts: the enqueue rules (consent, off by default, no provider, US numbers),
 * one row per order and kind under concurrency, at most 3 texts a day to one number, and the
 * sender on a fake clock: success, backoff, expiry, a crash between send and mark (never sent
 * twice), two senders at once, timeouts (given up for good). Every log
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
    // Random ids are taken out first: one can hold "555" by chance, which failed this check.
    const text = JSON.stringify(logged).replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g,
      '',
    );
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

    it('at most 3 texts to one number in any 24 hours: the fourth is skipped, the window slides', async () => {
      // Texts at 0 h, 1 h and 2 h.
      for (let i = 0; i < 3; i++) {
        expect((await messages().enqueue(input())).outcome).toBe('QUEUED');
        clock.advanceMinutes(60);
      }
      // 3 h after the first: a fourth order to the same number is not texted.
      const fourth = input();
      expect(await messages().enqueue(fourth)).toEqual({
        outcome: 'SKIPPED',
        reason: 'PHONE_DAILY_LIMIT',
      });
      expect(await rowsFor(fourth.orderId)).toEqual([]);
      // Another number, or another kind for an order already texted, is its own matter.
      expect((await messages().enqueue(input({ phone: '+18315550148' }))).outcome).toBe('QUEUED');
      // Sliding: 24 h after the first text one slot is free again, and only one.
      clock.advance(21 * 60 * 60_000 - 1);
      expect((await messages().enqueue(input())).outcome).toBe('SKIPPED');
      clock.advance(1);
      expect((await messages().enqueue(input())).outcome).toBe('QUEUED');
      expect(await messages().enqueue(input())).toEqual({
        outcome: 'SKIPPED',
        reason: 'PHONE_DAILY_LIMIT',
      });
      // Every row counts, sent or not: a failed or expired text still reached for the number.
      await db.updateTable('customer_messages').set({ status: 'EXPIRED' }).execute();
      expect((await messages().enqueue(input())).outcome).toBe('SKIPPED');
    });

    it('a repeat for an order already texted is ALREADY_QUEUED even at the limit', async () => {
      const first = input();
      expect((await messages().enqueue(first)).outcome).toBe('QUEUED');
      await messages().enqueue(input());
      await messages().enqueue(input());
      expect((await messages().enqueue(first)).outcome).toBe('ALREADY_QUEUED');
    });

    it('five enqueues at once to one number leave exactly 3 rows', async () => {
      const requests = Array.from({ length: 5 }, () => input());
      const results = await Promise.all(requests.map((r) => messages().enqueue(r)));
      expect(results.filter((r) => r.outcome === 'QUEUED')).toHaveLength(3);
      expect(results.filter((r) => r.outcome === 'SKIPPED')).toEqual([
        { outcome: 'SKIPPED', reason: 'PHONE_DAILY_LIMIT' },
        { outcome: 'SKIPPED', reason: 'PHONE_DAILY_LIMIT' },
      ]);
      const rows = await db
        .selectFrom('customer_messages')
        .select('id')
        .where('phone', '=', PHONE)
        .execute();
      expect(rows).toHaveLength(3);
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

    it('a crash between send and mark is never sent again: FAILED as OUTCOME_UNKNOWN', async () => {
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
      expect((await stored(id))?.status).toBe('SENDING');
      // After it, nobody knows whether the text went: it is dropped, never sent twice.
      clock.advance(1_001);
      expect((await sender(provider).runOnce()).claimed).toBe(0);
      clock.advanceMinutes(5);
      expect((await sender(provider).runOnce()).claimed).toBe(0);
      expect(provider.calls).toHaveLength(1);
      expect(await stored(id)).toMatchObject({
        status: 'FAILED',
        attempts: 1,
        errorCode: 'OUTCOME_UNKNOWN',
        providerMessageId: null,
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
      // Eight customers (one number may have only 3 texts a day).
      for (let i = 0; i < 8; i++) ids.push(await queue(slow, { phone: `+1831555016${String(i)}` }));
      const a = sender(slow, 'hub-a', { batchSize: 2 }),
        b = sender(slow, 'hub-b', { batchSize: 2 });
      // Small batches, so both senders keep claiming while the other is sending.
      for (let round = 0; round < 3; round++) await Promise.all([a.runOnce(), b.runOnce()]);
      expect(fake.calls).toHaveLength(8);
      expect(new Set(fake.calls.map((c) => c.idempotencyKey))).toEqual(new Set(ids));
      for (const id of ids) expect((await stored(id))?.status).toBe('SENT');
    });

    it('a send that never answers is given up for good: OUTCOME_UNKNOWN, never tried again', async () => {
      const provider = new FakeMessageProvider().hangNext();
      const id = await queue(provider);
      const s = sender(provider, 'hub-a', { sendTimeoutMs: 30, lockTimeoutMs: 1_000 });
      expect((await s.runOnce()).failed).toBe(1);
      expect(await stored(id)).toMatchObject({ status: 'FAILED', errorCode: 'OUTCOME_UNKNOWN' });
      clock.advance(5_000);
      expect((await s.runOnce()).claimed).toBe(0);
      expect(provider.calls).toHaveLength(1);
    });

    it('Twilio answering 201 and then stalling the body: one try, given up at its deadline', async () => {
      let fetches = 0;
      const stalled = vi.fn(() => {
        fetches += 1;
        // Headers arrive at once; the body never finishes (nor ends on the abort).
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"sid":'));
          },
        });
        return Promise.resolve(
          new Response(body, { status: 201, headers: { 'Content-Type': 'application/json' } }),
        );
      }) as unknown as typeof globalThis.fetch;
      const twilio = new TwilioMessageProvider(
        {
          accountSid: `AC${'1'.repeat(32)}`,
          apiKeySid: `SK${'2'.repeat(32)}`,
          apiKeySecret: 'SyntheticTwilioKeySecret0000abcd', // secret-scan: allow
          from: '+18315550100',
        },
        { fetch: stalled, timeoutMs: 30 },
      );
      const id = await queue(twilio);
      const s = sender(twilio, 'hub-a', { sendTimeoutMs: 2_000, lockTimeoutMs: 5_000 });
      expect((await s.runOnce()).failed).toBe(1);
      expect(await stored(id)).toMatchObject({
        status: 'FAILED',
        errorCode: 'TWILIO_TIMEOUT_OUTCOME_UNKNOWN',
      });
      clock.advanceMinutes(10);
      expect((await s.runOnce()).claimed).toBe(0);
      expect(fetches).toBe(1);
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
        // An hour: nothing here may depend on the poll coming round (R-84).
        pollMs: 3_600_000,
      });
      expect(s.looping).toBe(false);
      const running = s.start();
      expect(s.looping).toBe(true);
      // No clock: the test goes on when the text has reached the phone.
      await provider.whenDelivered(1);
      await s.stop();
      await running;
      expect(s.looping).toBe(false);
      expect((await stored(id))?.status).toBe('SENT');
      // Stopped: a nudge wakes nothing.
      s.poke();
      expect(s.looping).toBe(false);
    });

    it('a nudge that lands while a pass is looking is not lost: the loop looks once more, then rests', async () => {
      const provider = new FakeMessageProvider();
      const real = new CustomerMessageStore(db);
      // The real store, counting passes, with a moment to act in right after a pass has
      // found nothing to send. (Earlier tests may have left rows; they are sent first.)
      let passes = 0;
      let id: string | undefined;
      let passesAtRest: number | undefined;
      let rested: () => void = () => undefined;
      const rest = new Promise<void>((resolve) => {
        rested = resolve;
      });
      const store = Object.create(real) as CustomerMessageStore;
      store.failStale = (...args) => {
        passes += 1;
        return real.failStale(...args);
      };
      const s = new CustomerMessageSender({
        store,
        provider,
        clock,
        workerId: 'hub-nudge',
        log,
        pollMs: 3_600_000,
      });
      store.claimDue = async (...args) => {
        const claims = await real.claimDue(...args);
        if (claims.length > 0) return claims;
        if (id === undefined) {
          // Queued and nudged after the pass read the queue, before the loop goes idle.
          id = await queue(provider);
          s.poke();
        } else if (provider.delivered.has(id) && passesAtRest === undefined) {
          // The nudged pass sent it; this is the look after, which finds nothing.
          passesAtRest = passes;
          rested();
        }
        return claims;
      };
      const running = s.start();
      try {
        // With the nudge lost the loop would idle for its hour and this would never come.
        await rest;
        // One nudge is one extra look: once every step waiting on that last look has run,
        // the loop is idle and no further pass has begun.
        await new Promise((resolve) => setImmediate(resolve));
        expect(passes).toBe(passesAtRest);
      } finally {
        // Also when the check above fails: a loop left running would outlive the test.
        await s.stop();
        await running;
      }
      expect((await stored(id ?? ''))?.status).toBe('SENT');
    });

    it('refuses a claim shorter than a send', () => {
      expect(() =>
        sender(new FakeMessageProvider(), 'x', { sendTimeoutMs: 1_000, lockTimeoutMs: 1_000 }),
      ).toThrow();
    });
  });
});
