import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Uuid } from '@cassidys/domain';
import { fakeClock } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { ApiError, parseWith } from '../src/errors';

function testApp(): FastifyInstance {
  const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test', APP_VERSION: '9.9.9' });
  const clock = fakeClock('2026-11-07T19:00:00.000Z');
  const app = buildApp({
    config,
    clock,
    idGen: { next: () => 'req-generated' as Uuid },
  });
  // Every request happens one second after startup.
  clock.advance(1000);
  // Test-only routes exercising the error handler.
  app.get('/boom/api', { config: { public: true } }, () => {
    throw ApiError.conflict('ORDER_REVISION_CONFLICT', 'Order changed', {
      details: { expectedRevision: 3, actualRevision: 4 },
      path: 'expectedRevision',
    });
  });
  app.get('/boom/plain', { config: { public: true } }, () => {
    throw new Error('database password is hunter2');
  });
  app.post('/validate', { config: { public: true } }, (request) => {
    const body = parseWith(z.object({ qty: z.number().int().positive() }), request.body, 'body');
    return { qty: body.qty };
  });
  return app;
}

describe('hub api skeleton', () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    app = testApp();
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('GET /v1/health reports status, version, location, time and uptime', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      status: 'ok',
      service: 'cassidys-hub-api',
      version: '9.9.9',
      locationId: 'loc_test',
      checks: { database: 'not_configured' },
      cardPayments: false,
      // Tests never ask the internet (BLUEPRINT §5.2 check off).
      internet: 'off',
    });
    expect(body['time']).toBe('2026-11-07T19:00:01.000Z');
    expect(body['uptimeSeconds']).toBe(1);
  });

  it("GET /v1/health tells screens the shop's time zone and business-day cutoff", async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.json<{ location: unknown }>().location).toEqual({
      id: 'loc_test',
      name: 'loc_test',
      timeZone: 'America/Los_Angeles',
      businessDayCutoff: '04:00',
    });
  });

  it('generates a request id and echoes it in the response header', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(res.headers['x-request-id']).toBe('req-generated');
  });

  it('honours a well-formed incoming x-request-id and ignores a malformed one', async () => {
    const good = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { 'x-request-id': 'term-3.abc_123' },
    });
    expect(good.headers['x-request-id']).toBe('term-3.abc_123');

    const bad = await app.inject({
      method: 'GET',
      url: '/v1/health',
      headers: { 'x-request-id': 'has spaces <script>' },
    });
    expect(bad.headers['x-request-id']).toBe('req-generated');
  });

  it('unknown routes return the standard error body with 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route GET /v1/nope not found',
        retryable: false,
        requestId: 'req-generated',
      },
    });
  });

  it('ApiError maps to its status, code, details and path', async () => {
    const res = await app.inject({ method: 'GET', url: '/boom/api' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: {
        code: 'ORDER_REVISION_CONFLICT',
        message: 'Order changed',
        details: { expectedRevision: 3, actualRevision: 4 },
        path: 'expectedRevision',
        retryable: false,
        requestId: 'req-generated',
      },
    });
  });

  it('unexpected errors become a generic 500 that leaks nothing', async () => {
    const res = await app.inject({ method: 'GET', url: '/boom/plain' });
    expect(res.statusCode).toBe(500);
    const body = res.json<{ error: { code: string; message: string; retryable: boolean } }>();
    expect(body.error.code).toBe('INTERNAL_ERROR');
    // A bug fails the same way on every retry (wave 24 review): a queue must not loop on it.
    expect(body.error.retryable).toBe(false);
    expect(JSON.stringify(body)).not.toContain('hunter2');
  });

  it('malformed JSON is a 400 in the standard shape', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/validate',
      headers: { 'content-type': 'application/json' },
      payload: '{"qty": ',
    });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: { code: string; requestId: string } }>();
    expect(body.error.code).toMatch(/FST_ERR_CTP/);
    expect(body.error.requestId).toBe('req-generated');
  });

  it('parseWith turns zod issues into VALIDATION_FAILED with issue details', async () => {
    const res = await app.inject({ method: 'POST', url: '/validate', payload: { qty: -2 } });
    expect(res.statusCode).toBe(400);
    const body = res.json<{
      error: { code: string; path: string; details: { issues: { path: string }[] } };
    }>();
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.path).toBe('body');
    expect(body.error.details.issues[0]?.path).toBe('qty');

    const ok = await app.inject({ method: 'POST', url: '/validate', payload: { qty: 2 } });
    expect(ok.json()).toEqual({ qty: 2 });
  });
});
