import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import {
  CLIENT_ERRORS_PER_MINUTE,
  ClientErrorReceiptSchema,
  SupportIncidentDetailSchema,
  SupportIncidentListSchema,
} from '@cassidys/contracts';
import {
  createDb,
  IntegrationKeyStore,
  newToken,
  resetAndMigrate,
  sql,
  StaffStore,
  SupportIncidentStore,
  tokenHash,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, fakeClock, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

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

const STACK = [
  "TypeError: Cannot read properties of undefined (reading 'price')",
  '    at PizzaBuilder (http://localhost:4000/pos/assets/index-DYkf516u.js:1234:5678)',
  '    at OrderTotals (http://localhost:4000/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
].join('\n');

describe.skipIf(!base)('support routes (S0)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, logs: () => string;
  const location = systemIdGen.next(),
    other = systemIdGen.next();
  const clock = fakeClock('2026-11-16T18:00:00Z');
  let screens = 0;

  const report = (extra: Record<string, unknown> = {}) => ({
    app: 'POS',
    appVersion: '0.0.1',
    kind: 'CRASH',
    message: "Cannot read properties of undefined (reading 'price')",
    stack: STACK,
    occurredAt: clock.now().toISOString(),
    ...extra,
  });

  /** A freshly paired screen: its own rate-limit window. */
  async function pairScreen(name = `Screen ${String(++screens)}`) {
    const token = newToken();
    const id = systemIdGen.next();
    await new StaffStore(db).registerDevice({
      id,
      locationId: location,
      kind: 'TERMINAL',
      name,
      tokenHash: tokenHash(token),
      now: clock.now(),
    });
    return { id, headers: { 'x-device-token': token } };
  }

  const send = (headers: Record<string, string>, payload: object) =>
    app.inject({ method: 'POST', url: '/v1/client-errors', headers, payload });
  const get = (url: string, headers: Record<string, string> = staff.manager.headers) =>
    app.inject({ method: 'GET', url, headers });
  const act = (
    id: string,
    action: 'acknowledge' | 'resolve',
    payload: unknown = {},
    headers: Record<string, string> = staff.manager.headers,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/support/incidents/${id}/${action}`,
      headers,
      payload: payload as Record<string, unknown>,
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_support'),
    });
    await resetAndMigrate(db);
    for (const id of [location, other])
      await db
        .insertInto('locations')
        .values({
          id,
          slug: id === location ? 'support_api' : 'foreign_support',
          name: 'Synthetic',
          timezone: 'UTC',
          business_day_cutoff: '04:00',
          currency: 'USD',
          settings: '{}',
        })
        .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'support_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    logs = recordLogs(app);
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('takes reports from a paired device with nobody signed in, and nothing else', async () => {
    const screen = await pairScreen();
    const ok = await send(screen.headers, { reports: [report()] });
    expect(ok.statusCode).toBe(200);
    expect(ClientErrorReceiptSchema.parse(ok.json())).toEqual({ accepted: 1 });

    expect((await send({}, { reports: [report()] })).statusCode).toBe(401);
    // A staff session token alone (no paired device) is refused.
    expect(
      (await send({ authorization: `Bearer ${staff.manager.token}` }, { reports: [report()] }))
        .statusCode,
    ).toBe(401);
    // So is an integration key.
    const { key } = await new IntegrationKeyStore(db).create({
      id: systemIdGen.next(),
      locationId: location,
      name: 'phone agent',
      scope: 'ai-orders',
      now: clock.now(),
    });
    expect((await send({ 'x-api-key': key }, { reports: [report()] })).statusCode).toBe(401);

    const checkIn = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/v1/screens/check-in',
        headers,
        payload: { app: 'POS', appVersion: '0.0.1' },
      });
    expect((await checkIn(screen.headers)).statusCode).toBe(204);
    expect((await checkIn({ authorization: `Bearer ${staff.manager.token}` })).statusCode).toBe(
      401,
    );
  });

  it('refuses bodies with anything the contract does not name', async () => {
    const screen = await pairScreen();
    for (const payload of [
      { reports: [report({ url: 'http://hub/pos/orders/1' })] },
      { reports: [report()], device: 'x' },
      { reports: [] },
      { reports: [report({ screen: '/pos/orders/1' })] },
    ])
      expect((await send(screen.headers, payload)).statusCode).toBe(400);
    const badCheckIn = await app.inject({
      method: 'POST',
      url: '/v1/screens/check-in',
      headers: screen.headers,
      payload: { app: 'POS', appVersion: '0.0.1', url: 'x' },
    });
    expect(badCheckIn.statusCode).toBe(400);
    expect(
      (await act(systemIdGen.next(), 'resolve', { note: 'ok', by: 'someone' })).statusCode,
    ).toBe(400);
    expect((await get('/v1/support/incidents?status=closed')).statusCode).toBe(400);
    expect((await get('/v1/support/incidents/not-a-uuid')).statusCode).toBe(400);
  });

  it('counts entries in `reports` against the per-minute limit: not requests, not `count`', async () => {
    const screen = await pairScreen();
    // One entry that says it happened 1000 times is one entry.
    expect((await send(screen.headers, { reports: [report({ count: 1000 })] })).statusCode).toBe(
      200,
    );
    // A batch of 20 is 20 entries: 1 + 20 + 20 + 19 = 60 in this minute.
    for (const size of [20, 20, 19]) {
      const batch = Array.from({ length: size }, () => report());
      expect((await send(screen.headers, { reports: batch })).statusCode).toBe(200);
    }
    const refused = await send(screen.headers, { reports: [report()] });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: { code: 'CLIENT_ERRORS_LIMITED' } });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(CLIENT_ERRORS_PER_MINUTE).toBe(60);
    // Another screen has its own allowance.
    const second = await pairScreen();
    expect((await send(second.headers, { reports: [report()] })).statusCode).toBe(200);
    // A minute later the first may report again.
    clock.advanceSeconds(61);
    expect((await send(screen.headers, { reports: [report()] })).statusCode).toBe(200);
    staff = await refreshLogins(app, staff);
  });

  it('lets managers and the owner read and close incidents; a cashier may not', async () => {
    const screen = await pairScreen('Front counter');
    await send(screen.headers, {
      reports: [report({ kind: 'ERROR', message: 'Menu load failed with status 503' })],
    });
    expect((await get('/v1/support/incidents', staff.cashier.headers)).statusCode).toBe(403);
    expect((await get('/v1/support/incidents', screen.headers)).statusCode).toBe(401);
    expect((await get('/v1/support/incidents', staff.owner.headers)).statusCode).toBe(200);
    const list = SupportIncidentListSchema.parse((await get('/v1/support/incidents')).json());
    const incident = list.incidents.find((i) => i.detail === 'Menu load failed with status 503');
    expect(incident).toMatchObject({
      title: 'An error on the order screen',
      severity: 'warning',
      devices: [{ id: screen.id, name: 'Front counter' }],
    });
    const id = incident!.id;
    expect((await act(id, 'acknowledge', {}, staff.cashier.headers)).statusCode).toBe(403);

    const acked = await act(id, 'acknowledge', { note: 'looking into it' });
    expect(acked.statusCode).toBe(200);
    expect(SupportIncidentDetailSchema.parse(acked.json())).toMatchObject({
      status: 'ACKNOWLEDGED',
      acknowledgedBy: 'Manager',
    });
    expect((await act(id, 'acknowledge')).statusCode).toBe(200);
    const resolved = SupportIncidentDetailSchema.parse(
      (await act(id, 'resolve', {}, staff.owner.headers)).json(),
    );
    expect(resolved).toMatchObject({ status: 'RESOLVED', resolvedBy: 'Owner' });
    expect(resolved.history.map((h) => [h.type, h.by])).toEqual([
      ['RESOLVED', 'Owner'],
      ['ACKNOWLEDGED', 'Manager'],
      ['OPENED', 'Front counter'],
    ]);
    expect((await act(id, 'resolve')).statusCode).toBe(200);
    // Seen again: reopened.
    await send(screen.headers, {
      reports: [report({ kind: 'ERROR', message: 'Menu load failed with status 503' })],
    });
    const detail = SupportIncidentDetailSchema.parse(
      (await get(`/v1/support/incidents/${id}`)).json(),
    );
    expect(detail).toMatchObject({ status: 'OPEN', count: 2 });
    expect(detail.history[0]?.type).toBe('REOPENED');
    const all = SupportIncidentListSchema.parse(
      (await get('/v1/support/incidents?status=all')).json(),
    );
    expect(all.openCount).toBe(all.incidents.filter((i) => i.status === 'OPEN').length);
  });

  it("answers 404 for another location's incident and for an unknown one", async () => {
    const foreignDevice = systemIdGen.next();
    await new StaffStore(db).registerDevice({
      id: foreignDevice,
      locationId: other,
      kind: 'TERMINAL',
      name: 'Elsewhere',
      tokenHash: tokenHash(newToken()),
      now: clock.now(),
    });
    await new SupportIncidentStore(db, systemIdGen).report(
      other,
      { id: foreignDevice, name: 'Elsewhere' },
      [report({ message: 'Foreign only' })],
      clock.now(),
    );
    const [foreign] = (await new SupportIncidentStore(db, systemIdGen).list(other, 'all'))
      .incidents;
    for (const response of [
      await get(`/v1/support/incidents/${foreign!.id}`),
      await act(foreign!.id, 'acknowledge'),
      await act(foreign!.id, 'resolve'),
      await get(`/v1/support/incidents/${systemIdGen.next()}`),
    ]) {
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'SUPPORT_INCIDENT_NOT_FOUND' } });
    }
    const list = SupportIncidentListSchema.parse(
      (await get('/v1/support/incidents?status=all')).json(),
    );
    expect(list.incidents.map((i) => i.id)).not.toContain(foreign!.id);
    expect(
      (await new SupportIncidentStore(db, systemIdGen).detail(other, foreign!.id))?.status,
    ).toBe('OPEN');
  });

  it('keeps planted personal data out of the database, the answers and the log', async () => {
    const screen = await pairScreen();
    const planted = report({
      kind: 'REJECTION',
      message: 'Save failed for (831) 555-0188 dana.q@example.com at 42 Oak Street',
      stack: `${STACK}\n    at pay (http://localhost:4000/pos/assets/pay-Ab12Cd34.js:9:9) card 4111 1111 1111 1111`,
      componentStack:
        '\n    at OrderTotals (http://localhost:4000/pos/x.js?email=dana.q%40example.com:3:4)',
    });
    const before = logs().length;
    const sent = await send(screen.headers, { reports: [planted] });
    expect(sent.statusCode).toBe(200);
    const list = await get('/v1/support/incidents?status=all');
    const incident = SupportIncidentListSchema.parse(list.json()).incidents.find(
      (i) => i.kind === 'REJECTION',
    );
    const detail = await get(`/v1/support/incidents/${incident!.id}`);
    const parsed = SupportIncidentDetailSchema.parse(detail.json());
    const rows = JSON.stringify(
      (
        await sql`SELECT i.*, e.* FROM support_incidents i JOIN support_incident_events e ON e.incident_id = i.id WHERE i.id = ${incident!.id}`.execute(
          db,
        )
      ).rows,
    );
    const written = logs().slice(before);
    const secrets = ['555-0188', '5550188', 'dana.q', 'example.com', '42 Oak', '4111 1111'];
    for (const [where, text] of [
      ['database', rows],
      ['list', list.body],
      ['detail', detail.body],
      ['log', written],
    ] as const)
      for (const secret of secrets) expect(text, `${where}: ${secret}`).not.toContain(secret);
    // A developer still gets the files and line:column numbers.
    expect(parsed.stack).toContain('    at PizzaBuilder (/pos/assets/index-DYkf516u.js:1234:5678)');
    expect(parsed.stack).toContain(
      '    at OrderTotals (/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
    );
    expect(parsed.componentStack).toContain('    at OrderTotals (/pos/x.js:3:4)');
  });

  it('records check-ins: a quiet screen is found, one closed on purpose is not', async () => {
    const quiet = await pairScreen('Kitchen');
    const closed = await pairScreen('Back office PC');
    const checkIn = (headers: Record<string, string>, payload: unknown) =>
      app.inject({
        method: 'POST',
        url: '/v1/screens/check-in',
        headers,
        payload: payload as object,
      });
    expect((await checkIn(quiet.headers, { app: 'KDS', appVersion: '0.0.1' })).statusCode).toBe(
      204,
    );
    expect(
      (await checkIn(closed.headers, { app: 'ADMIN', appVersion: '0.0.1', closing: true }))
        .statusCode,
    ).toBe(204);
    const store = new SupportIncidentStore(db, systemIdGen);
    const later = new Date(clock.now().getTime() + 200_000);
    const ids = (await store.quietScreens(location, later, 120)).map((q) => q.deviceId);
    expect(ids).toContain(quiet.id);
    expect(ids).not.toContain(closed.id);
  });

  it('answers 503 without database text when the store fails', async () => {
    const screen = await pairScreen();
    const spy = vi
      .spyOn(SupportIncidentStore.prototype, 'report')
      .mockRejectedValue(new Error('duplicate key (detail)=(+18315550188)'));
    const before = logs().length;
    const failed = await send(screen.headers, { reports: [report()] });
    spy.mockRestore();
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('5550188');
    const written = logs().slice(before);
    expect(written).toContain('SERVICE_UNAVAILABLE'); // the failure was logged, cleaned
    expect(written).not.toContain('5550188');
  });
});
