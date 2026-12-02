import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import {
  createDb,
  newToken,
  resetAndMigrate,
  StaffStore,
  tokenHash,
  type Db,
} from '@cassidys/database';
import { systemIdGen, type AddressSuggester, type AddressSuggestQuery } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { loginWithPin, PINS, seedStaff, staffHeaders, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
const SHOP = { latitude: 36.97, longitude: -122.03 };

/** Everything the hub logs, from the root logger and every per-request child. */
function recordLogs(app: FastifyInstance): () => string {
  const seen: unknown[] = [];
  const watch = (logger: FastifyBaseLogger): FastifyBaseLogger =>
    new Proxy(logger, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        const fn = value as (...args: unknown[]) => unknown;
        if ((LEVELS as readonly (string | symbol)[]).includes(prop))
          return (...args: unknown[]) => {
            seen.push(args);
            return fn.apply(target, args);
          };
        if (prop === 'child')
          return (...args: unknown[]) => watch(fn.apply(target, args) as FastifyBaseLogger);
        return fn.bind(target);
      },
    });
  const realChild = app.log.child.bind(app.log);
  vi.spyOn(app.log, 'child').mockImplementation((...args) => watch(realChild(...args)));
  for (const level of LEVELS) {
    const real: (...args: unknown[]) => void = app.log[level].bind(app.log);
    vi.spyOn(app.log, level).mockImplementation((...args: unknown[]) => {
      seen.push(args);
      real(...args);
    });
  }
  return () => inspect(seen, { depth: 12 });
}

describe.skipIf(!base)('address suggestion API (wave 11)', () => {
  let db: Db, app: FastifyInstance, bare: FastifyInstance, staff: StaffFixture;
  let otherDevice: Record<string, string>;
  let logs: () => string;
  const location = systemIdGen.next();
  const received: AddressSuggestQuery[] = [];
  let answer: (query: AddressSuggestQuery) => Promise<readonly unknown[]>;
  const provider: AddressSuggester = {
    name: 'synthetic',
    suggest: (query) => {
      received.push(query);
      return answer(query);
    },
  };
  const street = (n: number) => ({
    line1: `${String(n)} Synthetic Street`,
    city: 'Testville',
    region: 'CA',
    postalCode: '95000',
    providerRef: `ref-${String(n)}`,
  });
  const ask = (
    payload: unknown,
    headers: Record<string, string> = staff.cashier.headers,
    target: FastifyInstance = app,
  ) =>
    target.inject({
      method: 'POST',
      url: '/v1/address-suggestions',
      headers,
      payload: payload as object,
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_address_suggest'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'suggest_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ routeSuggestions: { shop: SHOP } }),
      })
      .execute();
    const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'suggest_api' });
    app = buildApp({ config, db, addressSuggester: provider, outbox: { enabled: false } });
    bare = buildApp({ config, db, outbox: { enabled: false } });
    await app.ready();
    await bare.ready();
    staff = await seedStaff(db, app, location);
    // A second paired terminal, for the per-device limit.
    const token = newToken();
    await new StaffStore(db).registerDevice({
      id: systemIdGen.next(),
      locationId: location,
      kind: 'TERMINAL',
      name: 'Second terminal',
      tokenHash: tokenHash(token),
      now: new Date(),
    });
    const login = await loginWithPin(app, token, PINS.cashier, staff.cashier.employeeId);
    otherDevice = staffHeaders(login.token, token);
    logs = recordLogs(app);
  });
  afterAll(async () => {
    await app.close();
    await bare.close();
    await db.destroy();
  });
  beforeEach(() => {
    received.length = 0;
    answer = () => Promise.resolve([]);
  });

  it('needs a paired terminal and a signed-in staff member with CUSTOMER_VIEW', async () => {
    expect((await ask({ text: '100 Synthetic' }, {})).statusCode).toBe(401);
    // A staff session is issued on, and bound to, a paired terminal: a made-up one is refused.
    expect(
      (await ask({ text: '100 Synthetic' }, staffHeaders('not-a-session', staff.deviceToken)))
        .statusCode,
    ).toBe(401);
    await db
      .updateTable('employees')
      .set({ role_id: 'COOK' })
      .where('id', '=', staff.manager.employeeId)
      .execute();
    expect((await ask({ text: '100 Synthetic' }, staff.manager.headers)).statusCode).toBe(403);
    await db
      .updateTable('employees')
      .set({ role_id: 'MANAGER' })
      .where('id', '=', staff.manager.employeeId)
      .execute();
    expect(received).toHaveLength(0);
  });

  it('takes the typed text only: personal fields and short text are refused before any lookup', async () => {
    for (const payload of [
      { text: '100 Synthetic', customerId: systemIdGen.next() },
      { text: '100 Synthetic', name: 'Synthetic private name' },
      { text: '100 Synthetic', phone: '+18315550100' },
      { text: '100 Synthetic', latitude: 1, longitude: 1 },
      { text: '100' },
      {},
    ]) {
      const response = await ask(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(response.body).not.toContain('Synthetic private name');
    }
    expect(received).toHaveLength(0);
  });

  it('answers NOT_CONFIGURED when the hub has no lookup service', async () => {
    const response = await ask({ text: '100 Synthetic' }, staff.cashier.headers, bare);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'NOT_CONFIGURED' });
  });

  it('shapes the provider answer, caps it at five, and sends it only the text and the shop bias', async () => {
    answer = () =>
      Promise.resolve([
        street(1),
        { city: 'no street' },
        { ...street(2), coordinates: { latitude: 36.98, longitude: -122.02 } },
        street(3),
        street(4),
        street(5),
        street(6),
      ]);
    const response = await ask({ text: '  100 Synthetic ' });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ status: string; suggestions: Record<string, unknown>[] }>();
    expect(body.status).toBe('OK');
    expect(body.suggestions).toHaveLength(5);
    expect(body.suggestions[0]).toEqual({
      line1: '1 Synthetic Street',
      city: 'Testville',
      region: 'CA',
      postalCode: '95000',
    });
    expect(body.suggestions[1]).toMatchObject({ coordinates: { latitude: 36.98 } });
    expect(received).toEqual([{ text: '100 Synthetic', near: SHOP, country: 'US', limit: 5 }]);
  });

  it('hides a provider failure behind one plain message and logs nothing personal', async () => {
    answer = () =>
      Promise.reject(
        new Error('Upstream 401 for "100 Private Lane" with key sk_fake_provider_key'), // fake key; secret-scan: allow
      );
    const response = await ask({ text: '100 Private Lane' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: 'ADDRESS_SUGGEST_UNAVAILABLE', retryable: true },
    });
    expect(response.body).not.toMatch(/Upstream|Private Lane|sk_fake/);
    app.log.child({}).warn('recorder probe'); // proves the recorder sees request-style loggers
    const written = logs();
    expect(written).toContain('recorder probe');
    for (const secret of ['Private Lane', 'sk_fake', '100 Synthetic', 'Synthetic private name'])
      expect(written, secret).not.toContain(secret);
  });

  it('limits each terminal to sixty lookups a minute without slowing another terminal', async () => {
    let last = 0;
    for (let i = 0; i < 61; i += 1) last = (await ask({ text: '100 Synthetic' })).statusCode;
    expect(last).toBe(429);
    const limited = await ask({ text: '100 Synthetic' });
    expect(limited.json()).toMatchObject({ error: { code: 'ADDRESS_SUGGEST_RATE_LIMITED' } });
    expect(limited.headers['retry-after']).toBeDefined();
    expect((await ask({ text: '100 Synthetic' }, otherDevice)).statusCode).toBe(200);
  });
});
