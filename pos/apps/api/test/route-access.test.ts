import { describe, expect, it } from 'vitest';
import { fakeClock, SequenceIdGen } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';

/**
 * M10-T02 security review: the auth hook leaves a route open when it declares nothing, so a
 * route that forgets its `auth` would be public without anyone noticing. The hub now refuses
 * to start with such a route; open routes say `public: true`, and the list of open routes is
 * pinned here so a new one is a reviewed change.
 */
const make = () =>
  buildApp({
    config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test' }),
    clock: fakeClock('2026-11-09T19:00:00.000Z'),
    idGen: new SequenceIdGen(),
  });

describe('route access (M10-T02)', () => {
  it('opens only the reviewed public routes; everything else needs a credential', async () => {
    const app = make();
    await app.ready();
    const open = app.routeAccess
      .filter((r) => r.access === 'public')
      .map((r) => `${r.method} ${r.url}`)
      .sort();
    expect(open).toEqual(
      [
        'GET /v1/health', // status for terminals and the monitor; no private data
        'GET /v1/menu', // the published menu
        'GET /v1/integrations/ai/menu-schema', // the menu as the phone agent reads it
        'POST /v1/orders/quote', // prices a cart, saves nothing
        'POST /v1/devices/register', // the pairing code is the credential (rate-limited)
        'GET /v1/ws', // the WebSocket checks its own single-use ticket
      ].sort(),
    );
    expect(app.routeAccess.length).toBeGreaterThan(80);
    await app.close();
  });

  // M10-T02: browsers on shared terminals must not cache private answers, sniff types or
  // frame the hub; a route that manages its own caching (the menu's ETag) keeps it.
  it('sends security headers on every answer, and no-store unless a route caches', async () => {
    const app = make();
    await app.ready();
    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(health.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
    });
    const missing = await app.inject({ method: 'GET', url: '/v1/nothing-here' });
    expect(missing.headers['x-frame-options']).toBe('DENY');
    expect(missing.headers['cache-control']).toBe('no-store');
    await app.close();
  });

  // Support S0: screens report with only their device pairing (nobody signed in); the
  // incident list is for staff who manage devices (managers and the owner).
  it('guards the support routes as reviewed', async () => {
    const app = make();
    await app.ready();
    const support = app.routeAccess
      .filter((r) => /^\/v1\/(client-errors|screens\/|support\/)/.test(r.url))
      .map((r) => `${r.method} ${r.url} ${r.access}`)
      .sort();
    expect(support).toEqual(
      [
        'POST /v1/client-errors device',
        'POST /v1/screens/check-in device',
        'GET /v1/support/incidents DEVICE_REGISTER',
        'GET /v1/support/incidents/:id DEVICE_REGISTER',
        'POST /v1/support/incidents/:id/acknowledge DEVICE_REGISTER',
        'POST /v1/support/incidents/:id/resolve DEVICE_REGISTER',
      ].sort(),
    );
    await app.close();
  });

  // M7-T13: the phone agent's routes take its key only (scope ai-orders), never a person's
  // session; the order lookup for the agent's dashboard is one of them.
  it('guards the AI order routes with the agent key', async () => {
    const app = make();
    await app.ready();
    const ai = app.routeAccess
      .filter((r) => r.url.startsWith('/v1/integrations/ai-orders'))
      .map((r) => `${r.method} ${r.url} ${r.access}`)
      .sort();
    expect(ai).toEqual(
      [
        'GET /v1/integrations/ai-orders/status integration',
        'POST /v1/integrations/ai-orders/quote integration',
        'POST /v1/integrations/ai-orders integration',
        'POST /v1/integrations/ai-orders/:orderId/revise integration',
        'POST /v1/integrations/ai-orders/:orderId/cancel integration',
        'GET /v1/integrations/ai-orders/:orderId integration',
        'POST /v1/integrations/ai-orders/:orderId/transcript integration',
      ].sort(),
    );
    await app.close();
  });

  // ADR-0019: anyone who sees customers reads credit; anyone who edits customers may ask to
  // give or remove it (the route itself then needs a manager's PIN every time).
  it('guards the customer credit routes as reviewed', async () => {
    const app = make();
    await app.ready();
    const credits = app.routeAccess
      .filter((r) => r.url.startsWith('/v1/customers/:customerId/credits'))
      .map((r) => `${r.method} ${r.url} ${r.access}`)
      .sort();
    expect(credits).toEqual(
      [
        'GET /v1/customers/:customerId/credits CUSTOMER_VIEW',
        'POST /v1/customers/:customerId/credits CUSTOMER_EDIT',
        'POST /v1/customers/:customerId/credits/remove CUSTOMER_EDIT',
      ].sort(),
    );
    await app.close();
  });

  // M6-T06 and ADR-0019: recording a payment (Cash, Credit, or the credit on a customer's
  // file), and taking one back, need a signed-in person with the right named here. The finer
  // rules (a manager's PIN for every payment by credit, REFUND or a PIN for an undo) are the
  // routes' own and have their own tests.
  it('guards the payment record routes as reviewed', async () => {
    const app = make();
    await app.ready();
    const payments = app.routeAccess
      .filter((r) => /^\/v1\/(tenders(\/|$)|orders\/:id\/tenders$)/.test(r.url))
      .map((r) => `${r.method} ${r.url} ${r.access}`)
      .sort();
    expect(payments).toEqual(
      [
        'GET /v1/orders/:id/tenders PAYMENT_RECORD',
        'POST /v1/tenders PAYMENT_RECORD',
        'POST /v1/tenders/customer-credit PAYMENT_RECORD',
        // Note 12 (owner, 2026-11-25): Complete ticket, whoever may record a payment.
        'POST /v1/tenders/complete-ticket PAYMENT_RECORD',
        'POST /v1/tenders/undo PAYMENT_RECORD',
        'POST /v1/tenders/correct REFUND',
        'POST /v1/tenders/refund REFUND',
      ].sort(),
    );
    await app.close();
  });

  it('refuses to start with a route that declares neither auth nor public', async () => {
    const app = make();
    // Refused the moment it is registered, before the hub can serve anything.
    expect(() => app.get('/v1/forgot-auth', () => ({ secret: true }))).toThrow(
      /declares neither auth nor public/,
    );
    // An explicit HEAD route is checked too.
    expect(() =>
      app.route({ method: 'HEAD', url: '/v1/forgot-head', handler: () => undefined }),
    ).toThrow(/declares neither auth nor public/);
    await app.close().catch(() => undefined);
  });
});
