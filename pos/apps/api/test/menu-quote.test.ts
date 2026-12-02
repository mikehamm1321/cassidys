import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AiMenuSchemaSchema } from '@cassidys/contracts';
import { fakeClock, placeholderMenu, SequenceIdGen } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { MemoryMenuSource } from '../src/menu/source';

describe('GET /v1/menu and POST /v1/orders/quote (M2-T15)', () => {
  let app: FastifyInstance;
  let source: MemoryMenuSource;
  const LOCATION = 'loc_test';
  const MENU_ID = '00000000-0000-7000-8000-000000000001';

  beforeEach(async () => {
    source = new MemoryMenuSource();
    source.publish(placeholderMenu(LOCATION), MENU_ID);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: LOCATION }),
      clock: fakeClock('2026-11-07T19:00:00.000Z'),
      idGen: new SequenceIdGen(),
      menuSource: source,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
  });

  it('serves the latest published menu with its version id and checksum etag', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/menu' });
    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).toBe(`"${'0'.repeat(64)}"`);
    const body = res.json<{
      menuVersionId: string;
      version: number;
      document: { items: unknown[]; status: string };
    }>();
    expect(body.menuVersionId).toBe(MENU_ID);
    expect(body.version).toBe(1);
    expect(body.document.status).toBe('placeholder');
    expect(body.document.items.length).toBeGreaterThan(10);
  });

  it('serves the AI phone menu schema with its own ETag and answers 304 while unchanged (M7-T01)', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/integrations/ai/menu-schema' });
    expect(res.statusCode).toBe(200);
    const etag = res.headers.etag;
    expect(etag).toBe(`"ai-menu-v1-${MENU_ID}-${'0'.repeat(64)}"`);
    const schema = AiMenuSchemaSchema.parse(res.json());
    expect(schema).toMatchObject({
      schemaVersion: 'ai-menu/v1',
      locationId: LOCATION,
      menuVersionId: MENU_ID,
      version: 1,
      menuStatus: 'placeholder',
    });
    expect(schema.items.length).toBeGreaterThan(10);
    // No staff or device token needed: published data only, like /v1/menu.
    const again = await app.inject({
      method: 'GET',
      url: '/v1/integrations/ai/menu-schema',
      headers: { 'if-none-match': String(etag) },
    });
    expect(again.statusCode).toBe(304);
    expect(again.body).toBe('');
    // Weak tags and lists (as proxies send them) and * match too; another tag does not.
    for (const header of [`W/${String(etag)}`, `"other", ${String(etag)}`, '*']) {
      const res304 = await app.inject({
        method: 'GET',
        url: '/v1/integrations/ai/menu-schema',
        headers: { 'if-none-match': header },
      });
      expect(res304.statusCode).toBe(304);
    }
    const other = await app.inject({
      method: 'GET',
      url: '/v1/integrations/ai/menu-schema',
      headers: { 'if-none-match': '"ai-menu-v1-old"' },
    });
    expect(other.statusCode).toBe(200);
  });

  it('answers 503 for the AI menu schema before any menu is published', async () => {
    const empty = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: LOCATION }),
      clock: fakeClock('2026-11-07T19:00:00.000Z'),
      idGen: new SequenceIdGen(),
      menuSource: new MemoryMenuSource(),
    });
    await empty.ready();
    try {
      const res = await empty.inject({ method: 'GET', url: '/v1/integrations/ai/menu-schema' });
      expect(res.statusCode).toBe(503);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('MENU_NOT_PUBLISHED');
    } finally {
      await empty.close();
    }
  });

  it('prices a cart with the engine and reports which menu version was used', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/orders/quote',
      payload: {
        cart: { lines: [{ lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 2 }] },
        context: { at: '2026-11-07T19:00:00-08:00', channel: 'COUNTER', fulfillmentType: 'PICKUP' },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      ok: boolean;
      menuVersionId: string;
      subtotalCents: number;
      totalCents: number;
      warnings: string[];
    }>();
    expect(body.ok).toBe(true);
    expect(body.menuVersionId).toBe(MENU_ID);
    expect(body.subtotalCents).toBe(3198);
    expect(body.totalCents).toBe(3198);
    expect(body.warnings[0]).toMatch(/placeholder/);
  });

  it('returns pricing problems as ok:false with structured errors, still HTTP 200', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/orders/quote',
      payload: {
        cart: { lines: [{ itemId: 'pizza_chees', variantId: 'large' }], couponCodes: ['NOPE'] },
        context: {
          at: '2026-11-07T19:00:00-08:00',
          channel: 'AI_PHONE',
          fulfillmentType: 'PICKUP',
        },
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      ok: boolean;
      errors: { code: string; path: string; suggestions: string[] }[];
    }>();
    expect(body.ok).toBe(false);
    expect(body.errors.map((e) => e.code)).toEqual(['ITEM_UNKNOWN']);
    expect(body.errors[0]?.suggestions[0]).toBe('pizza_cheese');
  });

  it('rejects malformed requests with 400 VALIDATION_FAILED', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/orders/quote',
      payload: { cart: {}, context: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('VALIDATION_FAILED');
  });

  it('prices against a pinned menu version and 404s an unknown one', async () => {
    const pinned = await app.inject({
      method: 'POST',
      url: '/v1/orders/quote',
      payload: {
        cart: { lines: [] },
        context: { at: '2026-11-07T19:00:00-08:00', channel: 'WEB', fulfillmentType: 'PICKUP' },
        menuVersionId: MENU_ID,
      },
    });
    expect(pinned.json<{ ok: boolean; menuVersionId: string }>().menuVersionId).toBe(MENU_ID);
    const missing = await app.inject({
      method: 'POST',
      url: '/v1/orders/quote',
      payload: {
        cart: { lines: [] },
        context: { at: '2026-11-07T19:00:00-08:00', channel: 'WEB', fulfillmentType: 'PICKUP' },
        menuVersionId: '00000000-0000-7000-8000-000000000000',
      },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('answers 503 MENU_NOT_PUBLISHED when nothing is published yet', async () => {
    const empty = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_new' }),
      clock: fakeClock(),
      idGen: new SequenceIdGen(),
      menuSource: new MemoryMenuSource(),
    });
    await empty.ready();
    const res = await empty.inject({ method: 'GET', url: '/v1/menu' });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ error: { code: string; retryable: boolean } }>().error).toMatchObject({
      code: 'MENU_NOT_PUBLISHED',
      retryable: true,
    });
    await empty.close();
  });
});
