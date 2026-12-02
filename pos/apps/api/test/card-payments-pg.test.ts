import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot, PaymentOperationResult, ProviderBinding } from '@cassidys/contracts';
import {
  createDb,
  resetAndMigrate,
  MenuStore,
  OrderStore,
  PaymentAttemptStore,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import type { PaymentOperationTransport } from '@cassidys/payments';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import type { TransportFactory } from '../src/payments/card';

/**
 * M6-T03a2b5b: the hub wires card payments only when CARD_PAYMENTS=sandbox, resolves
 * saved attempts to their ORIGINAL binding only, and its background pass advances a
 * reserved attempt on the saved intent. The Stripe transport is replaced by a fake;
 * the real sandbox is exercised by the guarded smoke (T03a2b5c).
 */
const base = testDatabaseBaseUrl();
const SANDBOX = {
  NODE_ENV: 'test',
  LOCATION_ID: 'card_api',
  CARD_PAYMENTS: 'sandbox',
  STRIPE_RESTRICTED_KEY: 'rk_test_SyntheticCardApiKey', // secret-scan: allow
  STRIPE_ACCOUNT_ID: 'acct_SyntheticCardApi',
  STRIPE_TERMINAL_LOCATION_ID: 'tml_SyntheticCardApi',
  STRIPE_READER_ID: 'tmr_SyntheticCardApi',
};

describe.skipIf(!base)('card payments wiring (M6-T03a2b5b)', () => {
  let db: Db, menuId: string;
  const clock = fakeClock('2026-11-10T21:00:00Z');
  const location = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const apps: FastifyInstance[] = [];

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_card_payments'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'card_api',
        name: 'Card API',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menu.publish(location)).id;
  });
  afterAll(async () => {
    for (const app of apps) await app.close();
    await db.destroy();
  });

  async function boot(env: Record<string, string>, transport?: TransportFactory) {
    const app = buildApp({
      config: loadConfig(env),
      db,
      clock,
      outbox: { enabled: false },
      payments: { recovery: { enabled: true }, ...(transport ? { transport } : {}) },
    });
    apps.push(app);
    await app.ready();
    // The loop is exercised in unit tests; here each pass is driven by hand.
    await app.checkoutRecovery?.stop();
    return app;
  }

  /** A READY delivery order and a reserved card attempt on `binding`. */
  async function reserved(binding: ProviderBinding, baseCents = 3399) {
    const orderId = systemIdGen.next();
    const now = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id: orderId,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-10',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: now,
      submittedAt: now,
      createdBy: actor,
      createdAt: now,
      updatedAt: now,
      quote: {
        ok: true,
        menuVersionId: menuId,
        lines: [],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: baseCents,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: baseCents,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    await new OrderStore(db, clock, systemIdGen).create({
      snapshot,
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    const intent = {
      attemptId: systemIdGen.next(),
      orderId,
      expectedRevision: 1,
      baseCents,
      tipCents: 0,
      currency: 'usd' as const,
      captureMode: 'AUTOMATIC' as const,
      binding,
    };
    await new PaymentAttemptStore(db, clock, systemIdGen).reserve(location, intent, {
      key: systemIdGen.next(),
      actor,
      canCollect: true,
    });
    return intent.attemptId;
  }

  function fakeStripe(reference: string) {
    let waiting = false;
    const execute = vi.fn<PaymentOperationTransport['execute']>((command) => {
      if (command.kind === 'CREATE')
        return Promise.resolve({ kind: 'INTENT', reference, state: 'PENDING', receivedCents: 0 });
      if (command.kind === 'PROCESS') {
        waiting = true;
        return Promise.resolve({ kind: 'READER', reference, action: 'WAITING', failure: null });
      }
      return Promise.reject(new Error(`Unexpected ${command.kind}`));
    });
    const transport: PaymentOperationTransport = {
      execute,
      observeIntent: () =>
        Promise.resolve<PaymentOperationResult>({
          kind: 'INTENT',
          reference,
          state: 'PENDING',
          receivedCents: 0,
        }),
      observeReader: () =>
        Promise.resolve<PaymentOperationResult>({
          kind: 'READER',
          reference,
          action: waiting ? 'WAITING' : 'IDLE',
          failure: null,
        }),
    };
    return { transport, execute };
  }

  it('wires nothing while card payments are off', async () => {
    const app = await boot({ NODE_ENV: 'test', LOCATION_ID: 'card_api' });
    expect(app.cards).toBeUndefined();
    expect(app.checkoutRecovery).toBeUndefined();
  });

  it('advances a reserved attempt in the background through the configured binding only', async () => {
    const { transport, execute } = fakeStripe('pi_SyntheticCardApi');
    const factory = vi.fn<TransportFactory>(() => transport);
    const app = await boot(SANDBOX, factory);
    const cards = app.cards;
    if (cards === undefined) throw new Error('card payments not wired');
    expect(cards.binding).toEqual({
      provider: 'stripe',
      environment: 'TEST',
      accountId: SANDBOX.STRIPE_ACCOUNT_ID,
      terminalLocationId: SANDBOX.STRIPE_TERMINAL_LOCATION_ID,
      readerId: SANDBOX.STRIPE_READER_ID,
    });

    const attemptId = await reserved(cards.binding);
    // A saved attempt from another reader (or account) is never moved to today's binding.
    const foreign = await reserved({ ...cards.binding, readerId: 'tmr_SomeOtherReader' });

    expect(await app.checkoutRecovery?.runOnce()).toBe(2);
    expect(await cards.gateway.status(app.locationId, attemptId)).toMatchObject({
      phase: 'WAITING',
      presentations: 1,
    });
    expect(await cards.gateway.advance(app.locationId, foreign)).toMatchObject({
      state: 'CONFIGURATION_REQUIRED',
    });
    // The key reaches only the transport factory, once, with the configured binding.
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[0]).toBe(SANDBOX.STRIPE_RESTRICTED_KEY);
    expect(factory.mock.calls[0]?.[1]).toEqual(cards.binding);
    expect(execute.mock.calls.map(([c]) => c.kind)).toEqual(['CREATE', 'PROCESS']);

    // A later pass only polls: no second presentation of the same card.
    await app.checkoutRecovery?.runOnce();
    expect(execute.mock.calls.map(([c]) => c.kind)).toEqual(['CREATE', 'PROCESS']);
  });
});
