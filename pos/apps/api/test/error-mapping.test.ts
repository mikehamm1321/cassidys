import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { fakeClock, SequenceIdGen } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { classifyError, isTransientDatabaseError } from '../src/error-mapping';
import { MemoryIdempotencyStore } from '../src/idempotency';

/** A database error as `pg` raises it: a message, a SQLSTATE code and a detail quoting values. */
function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), {
    code,
    detail: 'Key (secret_value)=(do-not-echo) already exists.',
  });
}

interface ErrorBody {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: unknown;
    requestId: string;
  };
}

describe('the hub answers unknown errors honestly (wave 24 review)', () => {
  let app: FastifyInstance;
  let runs: number;
  const throwing = new Map<string, () => unknown>();

  beforeEach(async () => {
    runs = 0;
    const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test' });
    app = buildApp({
      config,
      clock: fakeClock('2026-11-15T19:00:00.000Z'),
      idGen: new SequenceIdGen(),
      idempotencyStore: new MemoryIdempotencyStore(),
    });
    app.get<{ Params: { kind: string } }>(
      '/test/throw/:kind',
      { config: { public: true } },
      (request) => {
        const make = throwing.get(request.params.kind);
        if (make === undefined) throw new Error('unknown test kind');
        throw make();
      },
    );
    app.post<{ Params: { kind: string } }>(
      '/test/once/:kind',
      { config: { public: true, idempotency: {} } },
      (request) => {
        runs++;
        const make = throwing.get(request.params.kind);
        if (make === undefined) throw new Error('unknown test kind');
        throw make();
      },
    );
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  const get = async (kind: string) => {
    const res = await app.inject({ method: 'GET', url: `/test/throw/${kind}` });
    return { status: res.statusCode, body: res.json<ErrorBody>(), raw: res.body };
  };

  it('a ZodError from a parse inside a store is 422, not retryable, and echoes no value', async () => {
    throwing.set('zod', () => {
      try {
        z.object({ phone: z.string().regex(/^\+1\d{10}$/), qty: z.number() }).parse({
          phone: 'value-that-must-not-leak',
          qty: 'also-secret',
        });
      } catch (error) {
        return error;
      }
      return new Error('the parse should have failed');
    });
    const res = await get('zod');
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UNPROCESSABLE');
    expect(res.body.error.retryable).toBe(false);
    expect(res.body.error.details).toEqual([
      { path: 'phone', code: 'invalid_format' },
      { path: 'qty', code: 'invalid_type' },
    ]);
    expect(res.raw).not.toContain('value-that-must-not-leak');
    expect(res.raw).not.toContain('also-secret');
  });

  it.each([
    ['08006', 'connection_failure'],
    ['08001', 'sqlclient_unable_to_establish_sqlconnection'],
    ['40001', 'could not serialize access'],
    ['40P01', 'deadlock detected'],
    ['57P01', 'terminating connection due to administrator command'],
    ['57014', 'canceling statement due to statement timeout'],
  ])('database error %s (%s) is 503 and retryable', async (code, message) => {
    throwing.set('db', () => pgError(code, message));
    const res = await get('db');
    expect(res.status).toBe(503);
    expect(res.body.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true });
    expect(res.raw).not.toContain('do-not-echo');
  });

  it('a pool connection timeout and a refused connection are 503 and retryable', async () => {
    throwing.set('pool', () => new Error('timeout exceeded when trying to connect'));
    throwing.set('refused', () =>
      Object.assign(new AggregateError([pgError('ECONNREFUSED', 'connect ECONNREFUSED')], ''), {
        code: undefined,
      }),
    );
    throwing.set('ended', () => new Error('Connection terminated unexpectedly'));
    for (const kind of ['pool', 'refused', 'ended']) {
      const res = await get(kind);
      expect(res.status, kind).toBe(503);
      expect(res.body.error.retryable, kind).toBe(true);
    }
  });

  it('an unhandled unique violation (23505) is 409, not retryable, and quotes no value', async () => {
    throwing.set('dup', () =>
      pgError('23505', 'duplicate key value violates unique constraint "x_key"'),
    );
    const res = await get('dup');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', retryable: false });
    expect(res.raw).not.toContain('do-not-echo');
    expect(res.raw).not.toContain('x_key');
  });

  it('any other error is 500 and not retryable (it fails the same way forever)', async () => {
    throwing.set('bug', () => new Error('Phone must be canonical'));
    throwing.set('other-sqlstate', () => pgError('22P02', 'invalid input syntax for type uuid'));
    for (const kind of ['bug', 'other-sqlstate']) {
      const res = await get(kind);
      expect(res.status, kind).toBe(500);
      expect(res.body.error, kind).toMatchObject({ code: 'INTERNAL_ERROR', retryable: false });
      expect(res.raw).not.toContain('canonical');
    }
  });

  it('a 422 is kept for its idempotency key; a 503 frees the key so the retry runs', async () => {
    throwing.set('zod', () => {
      const result = z.object({ qty: z.number() }).safeParse({ qty: 'x' });
      return result.success ? new Error('should fail') : result.error;
    });
    throwing.set('db', () => pgError('57P01', 'terminating connection'));
    const post = (kind: string, key: string) =>
      app.inject({
        method: 'POST',
        url: `/test/once/${kind}`,
        headers: { 'idempotency-key': key },
        payload: { qty: 1 },
      });
    expect((await post('zod', 'k-zod')).statusCode).toBe(422);
    const replay = await post('zod', 'k-zod');
    expect(replay.statusCode).toBe(422);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(runs).toBe(1);

    runs = 0;
    expect((await post('db', 'k-db')).statusCode).toBe(503);
    expect((await post('db', 'k-db')).statusCode).toBe(503);
    expect(runs).toBe(2);
  });

  it('classifyError leaves unknown errors alone and finds a transient cause', () => {
    expect(classifyError(new Error('plain'))).toBeUndefined();
    expect(
      isTransientDatabaseError(new Error('wrapped', { cause: pgError('08003', 'gone') })),
    ).toBe(true);
    expect(isTransientDatabaseError(pgError('23503', 'foreign key'))).toBe(false);
  });
});
