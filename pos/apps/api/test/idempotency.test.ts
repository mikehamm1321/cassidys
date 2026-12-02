import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { fakeClock, SequenceIdGen, type FakeClock } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { ApiError } from '../src/errors';
import { MemoryIdempotencyStore, requestFingerprint } from '../src/idempotency';

const KEY = 'term-1:order:abc123';

interface Harness {
  app: FastifyInstance;
  store: MemoryIdempotencyStore;
  clock: FakeClock;
  calls: { things: number; boom: number; reject: number };
  hold: { first?: Promise<void> };
}

async function harness(): Promise<Harness> {
  const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test' });
  const store = new MemoryIdempotencyStore();
  const clock = fakeClock('2026-11-07T19:00:00.000Z');
  const calls = { things: 0, boom: 0, reject: 0 };
  const app = buildApp({ config, clock, idGen: new SequenceIdGen(), idempotencyStore: store });

  app.post('/v1/things', { config: { public: true, idempotency: {} } }, async (request, reply) => {
    calls.things++;
    return reply.status(201).send({ id: `thing-${calls.things}`, got: request.body });
  });
  app.post('/v1/other', { config: { public: true, idempotency: {} } }, () => {
    return { route: 'other' };
  });
  app.post('/v1/boom', { config: { public: true, idempotency: {} } }, () => {
    calls.boom++;
    throw new Error('database went away');
  });
  app.post('/v1/reject', { config: { public: true, idempotency: {} } }, () => {
    calls.reject++;
    throw ApiError.unprocessable('OUT_OF_ZONE', 'Address is outside every delivery zone');
  });
  app.post('/v1/plain', { config: { public: true } }, () => ({ ok: true }));
  // A run that can be held open, standing in for a hub that died mid-request.
  const hold: { first?: Promise<void> } = {};
  let slowRuns = 0;
  app.post('/v1/slow', { config: { public: true, idempotency: {} } }, async (_request, reply) => {
    slowRuns++;
    calls.things++;
    if (slowRuns === 1 && hold.first !== undefined) await hold.first;
    return reply.status(201).send({ run: slowRuns });
  });
  await app.ready();
  return { app, store, clock, calls, hold };
}

function post(
  app: FastifyInstance,
  url: string,
  body: unknown,
  key: string | undefined,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url,
    payload: body as Record<string, unknown>,
    headers: key === undefined ? {} : { 'idempotency-key': key },
  });
}

describe('idempotency middleware (M1-T09)', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await harness();
  });
  afterEach(async () => {
    await h.app.close();
  });

  it('requires a well-formed Idempotency-Key on opted-in routes only', async () => {
    const missing = await post(h.app, '/v1/things', { a: 1 }, undefined);
    expect(missing.statusCode).toBe(400);
    expect(missing.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const bad = await post(h.app, '/v1/things', { a: 1 }, 'has space');
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_INVALID');

    const plain = await post(h.app, '/v1/plain', { a: 1 }, undefined);
    expect(plain.statusCode).toBe(200);
    expect(h.calls.things).toBe(0);
  });

  it('replays the stored response for the same key and body without re-running the handler', async () => {
    const first = await post(h.app, '/v1/things', { qty: 2, item: 'pizza_cheese' }, KEY);
    expect(first.statusCode).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();

    // Same content, different key order and whitespace.
    const second = await post(h.app, '/v1/things', { item: 'pizza_cheese', qty: 2 }, KEY);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json()).toEqual(first.json());
    expect(h.calls.things).toBe(1);
  });

  it('rejects the same key with a different body (422), and keeps the original', async () => {
    await post(h.app, '/v1/things', { qty: 2 }, KEY);
    const reused = await post(h.app, '/v1/things', { qty: 3 }, KEY);
    expect(reused.statusCode).toBe(422);
    expect(reused.json<{ error: { code: string } }>().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const replay = await post(h.app, '/v1/things', { qty: 2 }, KEY);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(h.calls.things).toBe(1);
  });

  it('scopes keys per route, so the same key on another route is a new request', async () => {
    await post(h.app, '/v1/things', { qty: 2 }, KEY);
    const other = await post(h.app, '/v1/other', { qty: 2 }, KEY);
    expect(other.statusCode).toBe(200);
    expect(other.headers['idempotent-replayed']).toBeUndefined();
  });

  it('releases the key when the handler fails server-side, so a retry runs again', async () => {
    const first = await post(h.app, '/v1/boom', { qty: 1 }, KEY);
    expect(first.statusCode).toBe(500);
    const retry = await post(h.app, '/v1/boom', { qty: 1 }, KEY);
    expect(retry.statusCode).toBe(500);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    expect(h.calls.boom).toBe(2);
    expect(h.store.size()).toBe(0);
  });

  it('stores and replays client errors (4xx) like any other outcome', async () => {
    const first = await post(h.app, '/v1/reject', { addr: 'far away' }, KEY);
    expect(first.statusCode).toBe(422);
    const again = await post(h.app, '/v1/reject', { addr: 'far away' }, KEY);
    expect(again.statusCode).toBe(422);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect(h.calls.reject).toBe(1);
  });

  it('answers 409 (retryable) while the original request is still in flight', async () => {
    const requestHash = requestFingerprint('POST', '/v1/things', { qty: 1 });
    await h.store.claim({
      scope: 'POST /v1/things',
      key: KEY,
      requestHash,
      expiresAt: new Date(h.clock.nowMs() + 60_000),
    });
    const res = await post(h.app, '/v1/things', { qty: 1 }, KEY);
    expect(res.statusCode).toBe(409);
    const body = res.json<{ error: { code: string; retryable: boolean } }>();
    expect(body.error.code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(body.error.retryable).toBe(true);
    expect(h.calls.things).toBe(0);
  });

  // Playbook OF-04: a hub that died mid-request left its claim behind. A retry must not be
  // refused for a day: an unfinished claim lapses after two minutes (no request takes that
  // long), while a finished answer is still replayed for 24 hours.
  it('lets a retry run once an unfinished claim is two minutes old', async () => {
    let finish!: () => void;
    h.hold.first = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = post(h.app, '/v1/slow', { qty: 1 }, KEY); // never answers (the hub "died")
    await new Promise((r) => setTimeout(r, 20));
    expect((await post(h.app, '/v1/slow', { qty: 1 }, KEY)).statusCode).toBe(409);
    h.clock.advance(121_000);
    const retry = await post(h.app, '/v1/slow', { qty: 1 }, KEY);
    expect(retry.statusCode).toBe(201);
    expect(h.calls.things).toBe(2);
    finish();
    await first;
    // A finished answer is replayed for hours, not two minutes.
    h.clock.advance(3 * 60 * 60 * 1000);
    const later = await post(h.app, '/v1/slow', { qty: 1 }, KEY);
    expect(later.headers['idempotent-replayed']).toBe('true');
    expect(h.calls.things).toBe(2);
  });

  it('treats an expired key as new', async () => {
    await post(h.app, '/v1/things', { qty: 1 }, KEY);
    h.clock.advance(25 * 60 * 60 * 1000); // past the 24h default TTL
    const res = await post(h.app, '/v1/things', { qty: 1 }, KEY);
    expect(res.statusCode).toBe(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(h.calls.things).toBe(2);
  });
});

describe('requestFingerprint', () => {
  it('is independent of object key order and sensitive to content, method and path', () => {
    const a = requestFingerprint('POST', '/v1/orders', { a: 1, b: [{ c: 2, d: 3 }] });
    const b = requestFingerprint('post', '/v1/orders', { b: [{ d: 3, c: 2 }], a: 1 });
    expect(a).toBe(b);
    expect(requestFingerprint('POST', '/v1/orders', { a: 2 })).not.toBe(a);
    expect(requestFingerprint('PUT', '/v1/orders', { a: 1, b: [{ c: 2, d: 3 }] })).not.toBe(a);
    expect(requestFingerprint('POST', '/v1/refunds', { a: 1, b: [{ c: 2, d: 3 }] })).not.toBe(a);
    expect(requestFingerprint('POST', '/x', undefined)).toBe(
      requestFingerprint('POST', '/x', null),
    );
  });
});
