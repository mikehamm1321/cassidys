import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  CustomerCreditChangeSchema,
  CustomerCreditsSchema,
  CUSTOMER_CREDIT_DEFAULT_MAX_GRANT_CENTS,
} from '@cassidys/contracts';
import { createDb, CustomerStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import {
  PINS,
  refreshLogins,
  seedStaff,
  type StaffFixture,
  type StaffLogin,
} from './helpers/staff';

/**
 * ADR-0019 customer credits through the hub: who may read and ask, a manager's PIN for every
 * grant and removal whoever is signed in (a manager and the owner too), the challenge bound to
 * the exact change, the limit and the balance checked before any PIN, a repeat counted once,
 * 404 for a customer that is not this shop's, and the audit row without the reason.
 */

/**
 * The challenge, worked out by hand (not with the hub's helper): SHA-256 of the canonical JSON
 * of { permission, change }, keys sorted at every level.
 */
function handChallenge(change: {
  action: 'GRANT' | 'REMOVE';
  customerId: string;
  cents: number;
  reason: string;
  orderId: string | null;
  overLimit: boolean;
}): string {
  const json =
    `{"change":{"action":"${change.action}","cents":${String(change.cents)},` +
    `"customerId":"${change.customerId}","orderId":${change.orderId === null ? 'null' : `"${change.orderId}"`},` +
    `"overLimit":${String(change.overLimit)},` +
    `"reason":${JSON.stringify(change.reason)}},"permission":"CUSTOMER_CREDIT"}`;
  return createHash('sha256').update(json).digest('hex');
}

describe('CUSTOMER_CREDIT_MAX_GRANT_CENTS', () => {
  it('defaults to $100.00, is read as whole cents, and stays between 1 and the hard maximum', () => {
    const load = (value?: string) =>
      loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'loc_test',
        ...(value === undefined ? {} : { CUSTOMER_CREDIT_MAX_GRANT_CENTS: value }),
      });
    expect(load().CUSTOMER_CREDIT_MAX_GRANT_CENTS).toBe(CUSTOMER_CREDIT_DEFAULT_MAX_GRANT_CENTS);
    expect(load().CUSTOMER_CREDIT_MAX_GRANT_CENTS).toBe(10_000);
    expect(load('2500').CUSTOMER_CREDIT_MAX_GRANT_CENTS).toBe(2500);
    expect(load('100000').CUSTOMER_CREDIT_MAX_GRANT_CENTS).toBe(100_000);
    for (const bad of ['0', '-5', '100001', '12.5', 'ten']) expect(() => load(bad), bad).toThrow();
  });
});

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer credit routes (ADR-0019)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-24T20:00:00Z');
  const location = systemIdGen.next();
  const elsewhere = systemIdGen.next();
  let key = 0;
  const nextKey = () => `credit-${String(++key)}`;
  const call = (
    method: 'GET' | 'POST',
    url: string,
    headers: Record<string, string>,
    payload?: object,
    idempotencyKey: string | null = nextKey(),
  ) =>
    app.inject({
      method,
      url,
      headers: {
        ...headers,
        ...(idempotencyKey === null ? {} : { 'idempotency-key': idempotencyKey }),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  const code = (r: { json: () => unknown }) => (r.json() as { error: { code: string } }).error.code;
  /** The refusal's details (the challenge, the limit, the balance), as the hub sent them. */
  type Details = { challenge: string; overLimit: boolean } & Record<string, unknown>;
  const details = (r: { json: () => unknown }): Details =>
    (r.json() as { error: { details: Details } }).error.details;

  const customer = async (locationId = location, name = 'Dana Credit') => {
    const id = systemIdGen.next();
    await new CustomerStore(db, clock, systemIdGen).save({
      id,
      locationId,
      expectedVersion: 0,
      key: `fixture-${id}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name,
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: '+18315550171', primary: true }],
        addresses: [],
      },
    });
    return id;
  };
  /** A manager's approval of CUSTOMER_CREDIT (or `permission`) asked for by `by`'s session. */
  const approve = async (
    by: StaffLogin,
    challenge: string | undefined,
    options: { permission?: string; pin?: string } = {},
  ) => {
    const r = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: by.headers,
      payload: {
        pin: options.pin ?? PINS.manager,
        permission: options.permission ?? 'CUSTOMER_CREDIT',
        reason: 'Customer credit',
        ...(challenge === undefined ? {} : { challenge }),
      },
    });
    expect(r.statusCode).toBe(201);
    return r.json<{ overrideId: string }>().overrideId;
  };
  const entries = (customerId: string) =>
    db
      .selectFrom('customer_credit_entries')
      .selectAll()
      .where('customer_id', '=', customerId)
      .orderBy('seq')
      .execute();
  /** Ask, get the challenge, have the manager approve it, send it again with the approval. */
  const granted = async (
    customerId: string,
    body: { cents: number; reason: string; orderId?: string },
    by: StaffLogin = staff.cashier,
  ) => {
    const url = `/v1/customers/${customerId}/credits`;
    const ask = await call('POST', url, by.headers, body);
    expect(ask.statusCode).toBe(403);
    const overrideId = await approve(by, details(ask).challenge);
    const done = await call('POST', url, by.headers, { ...body, overrideId });
    expect(done.statusCode).toBe(201);
    return CustomerCreditChangeSchema.parse(done.json());
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_credits'),
    });
    await resetAndMigrate(db);
    for (const [id, slug] of [
      [location, 'credits'],
      [elsewhere, 'credits_elsewhere'],
    ] as const)
      await db
        .insertInto('locations')
        .values({
          id,
          slug,
          name: slug,
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'credits' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('read: anyone who sees customers gets the balance, the entries and the limit', async () => {
    const id = await customer();
    const read = await call(
      'GET',
      `/v1/customers/${id}/credits`,
      staff.cashier.headers,
      undefined,
      null,
    );
    expect(read.statusCode).toBe(200);
    expect(CustomerCreditsSchema.parse(read.json())).toEqual({
      customerId: id,
      balanceCents: 0,
      entries: [],
      maxGrantCents: 10_000,
    });
    const anonymous = await app.inject({
      method: 'GET',
      url: `/v1/customers/${id}/credits`,
      headers: { 'x-device-token': staff.deviceToken },
    });
    expect(anonymous.statusCode).toBe(401);
    const bad = await call(
      'GET',
      '/v1/customers/not-a-uuid/credits',
      staff.cashier.headers,
      undefined,
      null,
    );
    expect(bad.statusCode).toBe(400);
  });

  it('a PIN every time: without an approval the cashier, the manager and the owner all get the challenge', async () => {
    const id = await customer();
    const body = { cents: 1200, reason: '  Burnt pizza  ' };
    const expected = handChallenge({
      action: 'GRANT',
      customerId: id,
      cents: 1200,
      reason: 'Burnt pizza',
      orderId: null,
      overLimit: false,
    });
    for (const who of [staff.cashier, staff.manager, staff.owner]) {
      const r = await call('POST', `/v1/customers/${id}/credits`, who.headers, body);
      expect(r.statusCode).toBe(403);
      expect(code(r)).toBe('PERMISSION_DENIED');
      expect(details(r)).toEqual({
        permission: 'CUSTOMER_CREDIT',
        overridable: true,
        challenge: expected,
        overLimit: false,
        maxGrantCents: 10_000,
      });
      const removal = await call('POST', `/v1/customers/${id}/credits/remove`, who.headers, {
        cents: 0 + 1,
        reason: 'Mistake',
      });
      // Nothing on the file: the balance answers first, before any PIN.
      expect(code(removal)).toBe('CUSTOMER_CREDIT_SHORT');
    }
    expect(await entries(id)).toEqual([]);
  });

  it('give: the challenge, the PIN, the entry; a repeat counts once; the approval works once', async () => {
    const id = await customer();
    const url = `/v1/customers/${id}/credits`;
    const body = { cents: 1250, reason: 'Burnt pizza, order 1042' };
    const ask = await call('POST', url, staff.cashier.headers, body);
    const overrideId = await approve(staff.cashier, details(ask).challenge);
    const sendKey = nextKey();
    const done = await call('POST', url, staff.cashier.headers, { ...body, overrideId }, sendKey);
    expect(done.statusCode).toBe(201);
    const change = CustomerCreditChangeSchema.parse(done.json());
    expect(change.balanceCents).toBe(1250);
    // The same request again (a retry): the same answer, nothing new written.
    const again = await call('POST', url, staff.cashier.headers, { ...body, overrideId }, sendKey);
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(change);
    // The approval, already spent, under a new key: refused.
    const reuse = await call('POST', url, staff.cashier.headers, { ...body, overrideId });
    expect(reuse.statusCode).toBe(403);
    expect(code(reuse)).toBe('APPROVAL_SPENT');
    expect(await entries(id)).toHaveLength(1);
    const read = CustomerCreditsSchema.parse(
      (await call('GET', url, staff.cashier.headers, undefined, null)).json(),
    );
    expect(read.balanceCents).toBe(1250);
    expect(read.entries).toEqual([
      {
        id: change.entryId,
        kind: 'GRANT',
        cents: 1250,
        orderId: null,
        orderNumber: null,
        reason: 'Burnt pizza, order 1042',
        enteredBy: { id: staff.cashier.employeeId, displayName: 'Cashier' },
        approvedBy: { id: staff.manager.employeeId, displayName: 'Manager' },
        createdAt: clock.nowIso(),
      },
    ]);
    // A manager signed in gives credit with their own PIN, like anyone else.
    const own = await granted(id, { cents: 50, reason: 'Cold fries' }, staff.manager);
    expect(own.balanceCents).toBe(1300);
    // The audit row: the amount, who, who approved; not the reason.
    const audit = await db
      .selectFrom('audit_logs')
      .select(['actor_employee_id', 'reason', 'details', 'target_type', 'target_id'])
      .where('action', '=', 'CUSTOMER_CREDIT_GRANTED')
      .where('target_id', '=', id)
      .execute();
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({
      actor_employee_id: staff.cashier.employeeId,
      target_type: 'customer',
      reason: null,
      details: {
        entryId: change.entryId,
        cents: 1250,
        approvedByEmployeeId: staff.manager.employeeId,
        overrideId,
      },
    });
    expect(JSON.stringify(audit)).not.toMatch(/Burnt|1042|Cold fries|Dana/);
  });

  it('a wrong approval writes nothing: another permission, another session, another change, expired, unknown', async () => {
    const id = await customer();
    const url = `/v1/customers/${id}/credits`;
    const body = { cents: 700, reason: 'Late' };
    const challenge = details(await call('POST', url, staff.cashier.headers, body)).challenge;
    const otherChange = handChallenge({
      action: 'GRANT',
      customerId: id,
      cents: 7000,
      reason: 'Late',
      orderId: null,
      overLimit: false,
    });
    const wrong = {
      'another permission': await approve(staff.cashier, challenge, { permission: 'REFUND' }),
      // The manager's own session asked for it: the cashier's request cannot spend it.
      'another session': await approve(staff.manager, challenge),
      'another change': await approve(staff.cashier, otherChange),
      'bound to nothing': await approve(staff.cashier, undefined),
      'no such approval': systemIdGen.next(),
    };
    for (const [why, overrideId] of Object.entries(wrong)) {
      const r = await call('POST', url, staff.cashier.headers, { ...body, overrideId });
      expect(r.statusCode, why).toBe(403);
      expect(code(r), why).toBe('APPROVAL_SPENT');
    }
    // An approval past its 90 seconds.
    const late = await approve(staff.cashier, challenge);
    clock.advance(91_000);
    staff = await refreshLogins(app, staff);
    const expired = await call('POST', url, staff.cashier.headers, { ...body, overrideId: late });
    expect(code(expired)).toBe('APPROVAL_SPENT');
    expect(await entries(id)).toEqual([]);
    expect(
      await db
        .selectFrom('audit_logs')
        .select('id')
        .where('action', 'in', ['CUSTOMER_CREDIT_GRANTED', 'MANAGER_OVERRIDE_USED'])
        .where('target_id', '=', id)
        .execute(),
    ).toEqual([]);
  });

  it('above the usual limit: allowed with a PIN given knowingly (overLimit in the challenge)', async () => {
    const id = await customer();
    const url = `/v1/customers/${id}/credits`;
    const body = { cents: 10_001, reason: 'Catering ruined' };
    const ask = await call('POST', url, staff.cashier.headers, body);
    expect(ask.statusCode).toBe(403);
    expect(code(ask)).toBe('PERMISSION_DENIED');
    const overChallenge = handChallenge({
      action: 'GRANT',
      customerId: id,
      cents: 10_001,
      reason: 'Catering ruined',
      orderId: null,
      overLimit: true,
    });
    expect(details(ask)).toEqual({
      permission: 'CUSTOMER_CREDIT',
      overridable: true,
      challenge: overChallenge,
      overLimit: true,
      maxGrantCents: 10_000,
    });
    // An approval bound to the same change but overLimit false cannot be spent on it.
    const unaware = await approve(
      staff.cashier,
      handChallenge({
        action: 'GRANT',
        customerId: id,
        cents: 10_001,
        reason: 'Catering ruined',
        orderId: null,
        overLimit: false,
      }),
    );
    const refused = await call('POST', url, staff.cashier.headers, {
      ...body,
      overrideId: unaware,
    });
    expect(refused.statusCode).toBe(403);
    expect(code(refused)).toBe('APPROVAL_SPENT');
    expect(await entries(id)).toEqual([]);
    // The approval given knowing it: written, and the audit row says so.
    const overrideId = await approve(staff.cashier, overChallenge);
    const done = await call('POST', url, staff.cashier.headers, { ...body, overrideId });
    expect(done.statusCode).toBe(201);
    expect(done.json()).toMatchObject({ balanceCents: 10_001 });
    const audit = await db
      .selectFrom('audit_logs')
      .select('details')
      .where('action', '=', 'CUSTOMER_CREDIT_GRANTED')
      .where('target_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({ cents: 10_001, overLimit: true });
    // Exactly the limit is within it.
    const atLimit = await call('POST', url, staff.cashier.headers, { cents: 10_000, reason: 'x' });
    expect(details(atLimit).overLimit).toBe(false);
    // The hard maximum still holds: the request itself is not valid, no PIN is asked for.
    const hard = await call('POST', url, staff.cashier.headers, { cents: 100_000, reason: 'x' });
    expect(details(hard).overLimit).toBe(true);
    const absurd = await call('POST', url, staff.cashier.headers, { cents: 100_001, reason: 'x' });
    expect(absurd.statusCode).toBe(400);
    const fraction = await call('POST', url, staff.cashier.headers, { cents: 12.5, reason: 'x' });
    expect(fraction.statusCode).toBe(400);
    expect(await entries(id)).toHaveLength(1);
  });

  it('remove: never more than the balance (409 with what is there, before the PIN), then with a PIN', async () => {
    const id = await customer();
    await granted(id, { cents: 900, reason: 'Burnt' });
    const url = `/v1/customers/${id}/credits/remove`;
    const short = await call('POST', url, staff.cashier.headers, { cents: 901, reason: 'Twice' });
    expect(short.statusCode).toBe(409);
    expect(code(short)).toBe('CUSTOMER_CREDIT_SHORT');
    expect(details(short)).toEqual({ balanceCents: 900 });
    const ask = await call('POST', url, staff.cashier.headers, { cents: 400, reason: ' Twice ' });
    expect(code(ask)).toBe('PERMISSION_DENIED');
    const challenge = details(ask).challenge;
    expect(challenge).toBe(
      handChallenge({
        action: 'REMOVE',
        customerId: id,
        cents: 400,
        reason: 'Twice',
        orderId: null,
        overLimit: false,
      }),
    );
    // An approval of a grant of the same amount does not remove.
    const grantShaped = await approve(
      staff.cashier,
      handChallenge({
        action: 'GRANT',
        customerId: id,
        cents: 400,
        reason: 'Twice',
        orderId: null,
        overLimit: false,
      }),
    );
    const misuse = await call('POST', url, staff.cashier.headers, {
      cents: 400,
      reason: 'Twice',
      overrideId: grantShaped,
    });
    expect(code(misuse)).toBe('APPROVAL_SPENT');
    const overrideId = await approve(staff.cashier, challenge);
    const done = await call('POST', url, staff.cashier.headers, {
      cents: 400,
      reason: 'Twice',
      overrideId,
    });
    expect(done.statusCode).toBe(201);
    expect(done.json()).toMatchObject({ balanceCents: 500 });
    const rows = await entries(id);
    expect(rows.map((r) => [r.kind, r.cents])).toEqual([
      ['GRANT', 900],
      ['REMOVE', -400],
    ]);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['details', 'reason'])
      .where('action', '=', 'CUSTOMER_CREDIT_REMOVED')
      .where('target_id', '=', id)
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({ reason: null, details: { cents: 400, balanceAfterCents: 500 } });
    expect(JSON.stringify(audit)).not.toContain('Twice');
  });

  it('a customer of another shop, or none, is 404 everywhere, before any PIN; an order not theirs is 404', async () => {
    const foreign = await customer(elsewhere, 'Far Away');
    for (const id of [foreign, systemIdGen.next()]) {
      const read = await call(
        'GET',
        `/v1/customers/${id}/credits`,
        staff.owner.headers,
        undefined,
        null,
      );
      expect(read.statusCode).toBe(404);
      expect(code(read)).toBe('CUSTOMER_NOT_FOUND');
      expect(read.body).not.toContain('Far Away');
      const give = await call('POST', `/v1/customers/${id}/credits`, staff.owner.headers, {
        cents: 100,
        reason: 'x',
      });
      expect(give.statusCode).toBe(404);
      const remove = await call('POST', `/v1/customers/${id}/credits/remove`, staff.owner.headers, {
        cents: 100,
        reason: 'x',
      });
      expect(remove.statusCode).toBe(404);
    }
    const id = await customer();
    const give = await call('POST', `/v1/customers/${id}/credits`, staff.owner.headers, {
      cents: 100,
      reason: 'x',
      orderId: systemIdGen.next(),
    });
    expect(give.statusCode).toBe(404);
    expect(code(give)).toBe('ORDER_NOT_FOUND');
    expect(await entries(foreign)).toEqual([]);
  });

  it('a key is required, and an unknown field is refused', async () => {
    const id = await customer();
    const noKey = await call(
      'POST',
      `/v1/customers/${id}/credits`,
      staff.cashier.headers,
      { cents: 100, reason: 'x' },
      null,
    );
    expect(noKey.statusCode).toBe(400);
    expect(code(noKey)).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const extra = await call('POST', `/v1/customers/${id}/credits/remove`, staff.cashier.headers, {
      cents: 100,
      reason: 'x',
      orderId: systemIdGen.next(),
    });
    expect(extra.statusCode).toBe(400);
  });
});
