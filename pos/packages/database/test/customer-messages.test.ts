import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CustomerExportSchema } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { CustomerStore } from '../src/customers/store';
import { PrivacyStore, privacySweep } from '../src/customers/privacy';
import { CustomerMessageStore } from '../src/messages/store';

/**
 * M8-T07 the order-text queue against PostgreSQL: one row per (order, kind), what the table
 * refuses, fenced claims, expiry, and the privacy tools (export, erasure, retention sweep).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer message queue (M8-T07)', () => {
  let db: Db;
  const clock = fakeClock('2026-11-10T20:00:00.000Z');
  const locationId = systemIdGen.next();
  const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
  const PHONE = '+18315550147';

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_customer_messages');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Message shop',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Counter',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: locationId,
        display_name: 'Manager',
        role_id: 'MANAGER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  const row = (over: Partial<Parameters<typeof CustomerMessageStore.insert>[1]> = {}) => ({
    id: systemIdGen.next(),
    locationId,
    orderId: systemIdGen.next(),
    kind: 'ACCEPTED_PICKUP' as const,
    phone: PHONE,
    body: "Cassidy's Pizza: order #41 is in. Pay $18.42 at pickup.",
    now: clock.now(),
    ...over,
  });

  it('keeps one row per order and kind, even when two inserts race', async () => {
    const orderId = systemIdGen.next();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => CustomerMessageStore.insert(db, row({ orderId }))),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
    const other = await CustomerMessageStore.insert(db, row({ orderId, kind: 'NOT_TAKEN' }));
    expect(other.created).toBe(true);
    const rows = await db
      .selectFrom('customer_messages')
      .select('id')
      .where('order_id', '=', orderId)
      .execute();
    expect(rows).toHaveLength(2);
  });

  it('the table refuses a row without consent, a non-US number, a long text or a raw error', async () => {
    const id = systemIdGen.next();
    await expect(
      CustomerMessageStore.insert(db, row({ phone: '+441632960961' })),
    ).rejects.toThrow();
    await expect(CustomerMessageStore.insert(db, row({ body: 'x'.repeat(161) }))).rejects.toThrow();
    await CustomerMessageStore.insert(db, row({ id }));
    await expect(
      db.updateTable('customer_messages').set({ opt_in: false }).where('id', '=', id).execute(),
    ).rejects.toThrow();
    await expect(
      db
        .updateTable('customer_messages')
        .set({ error_code: 'Invalid number +18315550147' })
        .where('id', '=', id)
        .execute(),
    ).rejects.toThrow();
  });

  it('a claim is fenced: a sender that lost it changes nothing', async () => {
    const store = new CustomerMessageStore(db);
    const id = systemIdGen.next();
    clock.advanceMinutes(1);
    await CustomerMessageStore.insert(db, row({ id, now: clock.now() }));
    const first = (
      await store.claimDue({
        workerId: 'a',
        now: clock.now(),
        batchSize: 50,
        lockTimeoutMs: 60_000,
      })
    ).find((c) => c.id === id);
    expect(first?.attempts).toBe(1);
    // Not stale yet: nobody else gets it.
    const none = await store.claimDue({
      workerId: 'b',
      now: clock.now(),
      batchSize: 50,
      lockTimeoutMs: 60_000,
    });
    expect(none.map((c) => c.id)).not.toContain(id);
    // Stale: never claimed again (at most once), and the sender that lost it changes nothing.
    clock.advanceSeconds(61);
    const later = await store.claimDue({
      workerId: 'b',
      now: clock.now(),
      batchSize: 50,
      lockTimeoutMs: 60_000,
    });
    expect(later.map((c) => c.id)).not.toContain(id);
    if (!first) throw new Error('claim missing');
    expect(await store.markSent(first, { now: clock.now(), providerMessageId: 'x1' })).toBe(false);
    expect(
      await store.markFailed(first, {
        now: clock.now(),
        code: 'LATE',
        retryable: true,
        retryDelayMs: 5_000,
      }),
    ).toBe('LOST');
    expect(await store.get(id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'OUTCOME_UNKNOWN',
      providerMessageId: null,
    });
  });

  it('a row left SENDING past the lock timeout is FAILED as OUTCOME_UNKNOWN, never sent again', async () => {
    const store = new CustomerMessageStore(db);
    const id = systemIdGen.next();
    clock.advanceMinutes(1);
    await CustomerMessageStore.insert(db, row({ id, now: clock.now() }));
    const claim = (
      await store.claimDue({
        workerId: 'a',
        now: clock.now(),
        batchSize: 50,
        lockTimeoutMs: 60_000,
      })
    ).find((c) => c.id === id);
    expect(claim?.attempts).toBe(1);
    // Still within the lock: untouched.
    clock.advanceSeconds(60);
    await store.claimDue({ workerId: 'b', now: clock.now(), batchSize: 50, lockTimeoutMs: 60_000 });
    expect((await store.get(id))?.status).toBe('SENDING');
    // Past it: whether the text went out is unknown, so it is dropped, and stays dropped.
    clock.advanceSeconds(1);
    const after = await store.claimDue({
      workerId: 'b',
      now: clock.now(),
      batchSize: 50,
      lockTimeoutMs: 60_000,
    });
    expect(after.map((c) => c.id)).not.toContain(id);
    expect(await store.get(id)).toMatchObject({
      status: 'FAILED',
      errorCode: 'OUTCOME_UNKNOWN',
      attempts: 1,
    });
    clock.advanceMinutes(5);
    const again = await store.claimDue({
      workerId: 'c',
      now: clock.now(),
      batchSize: 50,
      lockTimeoutMs: 60_000,
    });
    expect(again.map((c) => c.id)).not.toContain(id);
    expect((await store.get(id))?.status).toBe('FAILED');
  });

  it('expires a row nobody sent within 15 minutes', async () => {
    const store = new CustomerMessageStore(db);
    const id = systemIdGen.next();
    await CustomerMessageStore.insert(db, row({ id, now: clock.now() }));
    clock.advanceMinutes(14);
    await store.expireDue(clock.now(), 60_000);
    expect((await store.get(id))?.status).toBe('QUEUED');
    clock.advanceMinutes(1);
    expect(await store.expireDue(clock.now(), 60_000)).toBeGreaterThanOrEqual(1);
    expect((await store.get(id))?.status).toBe('EXPIRED');
    const late = await store.claimDue({
      workerId: 'a',
      now: clock.now(),
      batchSize: 50,
      lockTimeoutMs: 60_000,
    });
    expect(late.map((c) => c.id)).not.toContain(id);
  });

  it('a row a sender holds right now is not expired under it; one a crashed sender left is', async () => {
    const store = new CustomerMessageStore(db);
    const id = systemIdGen.next();
    await CustomerMessageStore.insert(db, row({ id, now: clock.now() }));
    // Claimed in the last seconds before its time is up: the send is on its way.
    clock.advanceMinutes(14);
    clock.advanceSeconds(50);
    const claim = (
      await store.claimDue({
        workerId: 'a',
        now: clock.now(),
        batchSize: 50,
        lockTimeoutMs: 60_000,
      })
    ).find((c) => c.id === id);
    if (!claim) throw new Error('claim missing');
    clock.advanceSeconds(20);
    await store.expireDue(clock.now(), 60_000);
    expect((await store.get(id))?.status).toBe('SENDING');
    // The provider took it: the sender's mark still counts.
    expect(await store.markSent(claim, { now: clock.now(), providerMessageId: 'p1' })).toBe(true);

    // The same, but the sender died holding it: once its claim is stale nobody knows whether
    // the text went out, so the sweep drops it as OUTCOME_UNKNOWN (never sent again).
    const dead = systemIdGen.next();
    await CustomerMessageStore.insert(db, row({ id: dead, now: clock.now() }));
    clock.advanceMinutes(14);
    clock.advanceSeconds(50);
    await store.claimDue({ workerId: 'a', now: clock.now(), batchSize: 50, lockTimeoutMs: 60_000 });
    clock.advanceSeconds(20);
    await store.expireDue(clock.now(), 60_000);
    expect((await store.get(dead))?.status).toBe('SENDING');
    clock.advanceSeconds(41);
    expect(await store.failStale(clock.now(), 60_000)).toBeGreaterThanOrEqual(1);
    expect(await store.get(dead)).toMatchObject({ status: 'FAILED', errorCode: 'OUTCOME_UNKNOWN' });
    await store.expireDue(clock.now(), 60_000);
    expect((await store.get(dead))?.status).toBe('FAILED');
  });

  it('export lists, erasure clears, the sweep deletes after 30 days', async () => {
    const customerId = systemIdGen.next();
    const phone = '+18315550188';
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: `fixture-${customerId}`,
      actor,
      details: {
        name: 'Texted Person',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: phone, primary: true }],
        addresses: [],
      },
    });
    const sent = systemIdGen.next(),
      waiting = systemIdGen.next(),
      someoneElse = systemIdGen.next();
    await CustomerMessageStore.insert(db, row({ id: sent, phone, now: clock.now() }));
    await db
      .updateTable('customer_messages')
      .set({ status: 'SENT', sent_at: clock.now(), provider_message_id: 'p1' })
      .where('id', '=', sent)
      .execute();
    await CustomerMessageStore.insert(db, row({ id: waiting, phone, now: clock.now() }));
    await CustomerMessageStore.insert(db, row({ id: someoneElse, now: clock.now() }));

    const privacy = new PrivacyStore(db, clock, systemIdGen);
    const exported = CustomerExportSchema.parse(await privacy.export(locationId, customerId));
    expect(exported.customerMessages?.map((m) => [m.status, m.phone])).toEqual([
      ['SENT', phone],
      ['QUEUED', phone],
    ]);

    await privacy.erase({ locationId, customerId, reason: 'CUSTOMER_REQUEST', actor });
    const store = new CustomerMessageStore(db);
    expect(await store.get(sent)).toMatchObject({ phone: null, body: null, status: 'SENT' });
    expect(await store.get(waiting)).toMatchObject({
      phone: null,
      body: null,
      status: 'FAILED',
      errorCode: 'ERASED',
    });
    expect((await store.get(someoneElse))?.phone).toBe(PHONE);
    const left = await db
      .selectFrom('customer_messages')
      .select('id')
      .where('phone', '=', phone)
      .execute();
    expect(left).toEqual([]);

    // Retention: 30 days by default, the boundary kept.
    const now = new Date(clock.now().getTime() + 30 * 86_400_000);
    await privacySweep(db, { now, callerRetentionDays: 90 });
    expect((await store.get(someoneElse))?.id).toBe(someoneElse);
    const later = new Date(now.getTime() + 1);
    const swept = await privacySweep(db, { now: later, callerRetentionDays: 90 });
    expect(swept.customerMessagesDeleted).toBeGreaterThanOrEqual(3);
    expect(await store.get(someoneElse)).toBeUndefined();
    await expect(
      privacySweep(db, { now: later, callerRetentionDays: 90, messageRetentionDays: 0 }),
    ).rejects.toThrow();
  });

  it('erasure while a sender holds a text: FAILED as ERASED, and the late mark changes nothing', async () => {
    const customerId = systemIdGen.next();
    const phone = '+18315550189';
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: `fixture-${customerId}`,
      actor,
      details: {
        name: 'Held Person',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: phone, primary: true }],
        addresses: [],
      },
    });
    const store = new CustomerMessageStore(db);
    const id = systemIdGen.next();
    await CustomerMessageStore.insert(db, row({ id, phone, now: clock.now() }));
    const held = (
      await store.claimDue({
        workerId: 'a',
        now: clock.now(),
        batchSize: 50,
        lockTimeoutMs: 60_000,
      })
    ).find((c) => c.id === id);
    if (!held) throw new Error('claim missing');
    expect((await store.get(id))?.status).toBe('SENDING');

    await new PrivacyStore(db, clock, systemIdGen).erase({
      locationId,
      customerId,
      reason: 'CUSTOMER_REQUEST',
      actor,
    });
    // Not left SENDING with no claim (nothing would ever settle it): given up as erased.
    expect(await store.get(id)).toMatchObject({
      phone: null,
      body: null,
      status: 'FAILED',
      errorCode: 'ERASED',
    });
    expect(await store.markSent(held, { now: clock.now(), providerMessageId: 'late' })).toBe(false);
    expect(await store.get(id)).toMatchObject({ status: 'FAILED', errorCode: 'ERASED' });
  });
});
