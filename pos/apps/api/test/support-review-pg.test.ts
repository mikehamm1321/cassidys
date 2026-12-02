import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { CLIENT_ERRORS_PER_MINUTE } from '@cassidys/contracts';
import {
  createDb,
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
import { CLIENT_ERROR_BYTES_PER_MINUTE } from '../src/routes/support';

/** Review of S0 (2026-11-16), route findings 1 (bytes), 5 and 9, reproduced before the fix. */
const base = testDatabaseBaseUrl();
const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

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

describe.skipIf(!base)('support routes after review (S0h)', () => {
  let db: Db, app: FastifyInstance, logs: () => string;
  const location = systemIdGen.next();
  const clock = fakeClock('2026-11-16T18:00:00Z');
  const report = (extra: Record<string, unknown> = {}) => ({
    app: 'POS',
    appVersion: '0.0.1',
    kind: 'ERROR',
    message: 'Menu load failed with status 503',
    occurredAt: clock.now().toISOString(),
    ...extra,
  });
  const batch = (size: number, extra: Record<string, unknown> = {}) => ({
    reports: Array.from({ length: size }, () => report(extra)),
  });
  async function pairScreen() {
    const token = newToken();
    await new StaffStore(db).registerDevice({
      id: systemIdGen.next(),
      locationId: location,
      kind: 'TERMINAL',
      name: 'Screen',
      tokenHash: tokenHash(token),
      now: clock.now(),
    });
    return { 'x-device-token': token };
  }
  const send = (headers: Record<string, string>, payload: object) =>
    app.inject({ method: 'POST', url: '/v1/client-errors', headers, payload });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_support_review'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'support_review',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'support_review' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    logs = recordLogs(app);
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('refuses a batch that does not fit whole, and that refusal costs nothing', async () => {
    const screen = await pairScreen();
    expect(CLIENT_ERRORS_PER_MINUTE).toBe(60);
    for (const size of [20, 20, 5]) expect((await send(screen, batch(size))).statusCode).toBe(200);
    // 15 slots left: a batch of 20 is refused …
    const refused = await send(screen, batch(20));
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: { code: 'CLIENT_ERRORS_LIMITED' } });
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    // … and took none of them: a batch of 15 still fits.
    expect((await send(screen, batch(15))).statusCode).toBe(200);
    expect((await send(screen, batch(1))).statusCode).toBe(429);
  });

  it('limits the bytes of report text per device per minute', async () => {
    const screen = await pairScreen();
    const big = {
      message: 'x'.repeat(500),
      stack: 'y'.repeat(4_000),
      componentStack: 'z'.repeat(4_000),
    };
    // 20 × 8,500 = 170,000 bytes: fits once; a second such batch would pass 200,000.
    expect(20 * 8_500).toBeLessThan(CLIENT_ERROR_BYTES_PER_MINUTE);
    expect((await send(screen, batch(20, big))).statusCode).toBe(200);
    const refused = await send(screen, batch(20, big));
    expect(refused.statusCode).toBe(429);
    // Entries were not the reason (20 of 60): small reports still fit.
    expect((await send(screen, batch(3))).statusCode).toBe(200);
    clock.advanceSeconds(61);
    expect((await send(screen, batch(20, big))).statusCode).toBe(200);
  });

  it('logs a failure with its route, class and SQLSTATE only', async () => {
    const screen = await pairScreen();
    // A real failing statement whose parameter is a planted phone number.
    const spy = vi.spyOn(SupportIncidentStore.prototype, 'report').mockImplementation(async () => {
      await sql`SELECT ${'+1 (831) 555-0188'}::int`.execute(db);
      return { accepted: 0 };
    });
    const before = logs().length;
    const failed = await send(screen, batch(1));
    spy.mockRestore();
    expect(failed.statusCode).toBe(503);
    expect(failed.body).not.toContain('555-0188');
    const written = logs().slice(before);
    expect(written).toContain('support store failed');
    expect(written).toContain('POST /v1/client-errors');
    expect(written).toContain('22P02');
    expect(written).toContain('DatabaseError');
    expect(written).not.toContain('555-0188');
    expect(written).not.toContain('invalid input syntax');
  });
});
