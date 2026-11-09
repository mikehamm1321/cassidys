/**
 * Guarded Stripe TEST-sandbox smoke for card checkout (M6-T03a2b5c, Q-38).
 *
 *   pnpm --filter @cassidys/app-api smoke:card-sandbox -- --confirm-sandbox
 *
 * Exercises the real hub gateway, durable journal and pinned Stripe transport against
 * the approved Cassidy's POS Development sandbox and its simulated reader:
 *   A. reserve → CREATE → PROCESS → simulated default test card → capture booked once
 *      through the inbox/ledger → reader released with fresh idle evidence;
 *   B. reserve → CREATE → PROCESS → staff cancel → reader action and intent cancelled
 *      → reservation released → reader released;
 *   C. MANUAL capture: the card authorizes, the hub's own CAPTURE operation books it.
 *
 * Guards: refuses without --confirm-sandbox; restricted TEST keys only (config and
 * client both refuse live/secret keys); requires TEST_DATABASE_URL and writes only to
 * the isolated cassidys_test_card_sandbox_smoke database, reset each run (never the
 * DATABASE_URL database); refuses while a hub answers on HOST:PORT, because a dev hub
 * with CARD_PAYMENTS=sandbox would share the same simulated reader (override with
 * --allow-running-hub only if that hub has card payments off); no card data is sent
 * (the simulator's documented default card). Evidence (states, ids, timings; never the key) is written
 * to logs/card-sandbox-smoke-<time>.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OrderSnapshot, ProviderBinding } from '@cassidys/contracts';
import { createDb, MenuStore, OrderStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { presentSandboxTestCard } from '@cassidys/payments/sandbox';
import { ensureTestDatabase, placeholderMenuInput } from '@cassidys/testing';
import { loadConfig } from '../src/config';
import { cardPayments, type CardPayments } from '../src/payments/card';

const SMOKE_DB = 'cassidys_test_card_sandbox_smoke';
const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
const evidence: Record<string, unknown> = { startedAt: new Date().toISOString(), scenarios: {} };

function fail(message: string): never {
  process.stderr.write(`card-sandbox-smoke: ${message}\n`);
  process.exit(1);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function order(db: Db, locationId: string, menuId: string, baseCents: number) {
  const orderId = systemIdGen.next();
  const now = new Date().toISOString();
  const snapshot: OrderSnapshot = {
    id: orderId,
    locationId,
    revision: 1,
    channel: 'COUNTER',
    // ConfirmedCardStore books DELIVERY captures today (counter eligibility is T05 work).
    fulfillment: { type: 'DELIVERY' },
    fulfillmentStatus: 'READY',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: now.slice(0, 10),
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
  await new OrderStore(db, systemClock, systemIdGen).create({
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
    occurredAt: new Date(),
  });
  return orderId;
}

/** Advance until `want` (or a state that can never become it), at most `timeoutMs`. */
async function until(
  cards: CardPayments,
  locationId: string,
  attemptId: string,
  want: string,
  timeoutMs: number,
) {
  const states: string[] = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const step = await cards.gateway.advance(locationId, attemptId);
    if (states.at(-1) !== step.state) states.push(step.state);
    if (step.state === want) return { step, states };
    if (['EXCEPTION', 'CONFIGURATION_REQUIRED', 'DECLINED'].includes(step.state))
      return { step, states };
    if (Date.now() > deadline) return { step, states };
    await sleep(1_500);
  }
}

async function scenario(
  name: string,
  run: () => Promise<Record<string, unknown>>,
): Promise<boolean> {
  const started = Date.now();
  try {
    const result = await run();
    (evidence['scenarios'] as Record<string, unknown>)[name] = {
      ...result,
      ms: Date.now() - started,
    };
    process.stdout.write(`${result['passed'] === true ? 'PASS' : 'FAIL'} ${name}\n`);
    return result['passed'] === true;
  } catch (error) {
    // Boundary errors carry only a code (OUTCOME_UNKNOWN, PROVIDER_ACCESS_DENIED, …).
    const code = error instanceof Error ? error.message : String(error);
    (evidence['scenarios'] as Record<string, unknown>)[name] = {
      passed: false,
      error: code,
      ms: Date.now() - started,
    };
    process.stdout.write(`FAIL ${name}: ${code}\n`);
    return false;
  }
}

async function main() {
  if (!process.argv.includes('--confirm-sandbox'))
    fail(
      'refusing to call Stripe without --confirm-sandbox (TEST sandbox, simulated reader, isolated test DB)',
    );
  const config = loadConfig({ ...process.env, NODE_ENV: 'test', CARD_PAYMENTS: 'sandbox' });
  const key = config.STRIPE_RESTRICTED_KEY;
  if (key === undefined) fail('STRIPE_RESTRICTED_KEY missing (expected in .env.stripe-sandbox)');
  const base = process.env['TEST_DATABASE_URL'];
  if (base === undefined || base === '')
    fail('TEST_DATABASE_URL is required; the dev database is never used');
  if (!process.argv.includes('--allow-running-hub')) {
    const hub = `http://${config.HOST}:${String(config.PORT)}/v1/health`;
    const answering = await fetch(hub, { signal: AbortSignal.timeout(1_000) }).then(
      () => true,
      () => false,
    );
    if (answering)
      fail(
        `a hub answers at ${hub}; stop it first (it may hold the same simulated reader) or pass --allow-running-hub if its card payments are off`,
      );
  }
  const db = createDb({ connectionString: await ensureTestDatabase(base, SMOKE_DB) });
  try {
    await resetAndMigrate(db);
    const locationId = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: `card_smoke_${Date.now()}`,
        name: 'Card sandbox smoke (synthetic)',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const cards = cardPayments(config, db, systemClock, systemIdGen);
    if (cards === undefined) fail('card payments did not configure');
    const binding: ProviderBinding = cards.binding;
    evidence['binding'] = binding;
    evidence['adapterVersion'] = cards.adapterVersion;

    const reserve = async (
      baseCents: number,
      captureMode: 'AUTOMATIC' | 'MANUAL' = 'AUTOMATIC',
    ) => {
      const attemptId = systemIdGen.next();
      const intent = {
        attemptId,
        orderId: await order(db, locationId, menuId, baseCents),
        expectedRevision: 1,
        baseCents,
        tipCents: 0,
        currency: 'usd' as const,
        captureMode,
        binding,
      };
      const first = await cards.gateway.start(locationId, intent, {
        key: systemIdGen.next(),
        actor,
        canCollect: true,
      });
      return { attemptId, orderId: intent.orderId, first };
    };
    const operations = async (attemptId: string) =>
      (
        await db
          .selectFrom('payment_operations')
          .select(['kind', 'operation_key'])
          .where('attempt_id', '=', attemptId)
          .orderBy('created_at')
          .execute()
      ).map((o) => `${o.kind}:${o.operation_key.split(':').at(-1) ?? ''}`);

    const captured = await scenario('A capture with simulated default card', async () => {
      const { attemptId, orderId, first } = await reserve(1234);
      const waiting = await until(cards, locationId, attemptId, 'WAITING', 20_000);
      if (waiting.step.state !== 'WAITING')
        return { passed: false, first: first.state, states: waiting.states };
      const presented = await presentSandboxTestCard(key, binding.readerId);
      const done = await until(cards, locationId, attemptId, 'CAPTURED', 45_000);
      const payments = await db
        .selectFrom('payments')
        .select(['amount_cents'])
        .where('order_id', '=', orderId)
        .execute();
      const status = await cards.gateway.status(locationId, attemptId);
      // Release needs a fresh idle reading; give the simulator a moment if needed.
      let released = done.step.readerReleased === true;
      for (let i = 0; !released && i < 5; i += 1) {
        await sleep(1_500);
        released = (await cards.gateway.advance(locationId, attemptId)).readerReleased === true;
      }
      return {
        passed:
          done.step.state === 'CAPTURED' &&
          payments.length === 1 &&
          payments[0]?.amount_cents === 1234 &&
          status.phase === 'CAPTURED' &&
          released,
        first: first.state,
        states: [...waiting.states, ...done.states],
        reference: (
          await db
            .selectFrom('payment_attempts')
            .select('provider_ref')
            .where('id', '=', attemptId)
            .executeTakeFirst()
        )?.provider_ref,
        simulator: presented.actionStatus,
        payments: payments.length,
        readerReleased: released,
        operations: await operations(attemptId),
      };
    });

    const cancelled = await scenario('B staff cancel while waiting', async () => {
      const { attemptId, first } = await reserve(2345);
      const waiting = await until(cards, locationId, attemptId, 'WAITING', 20_000);
      if (waiting.step.state !== 'WAITING')
        return { passed: false, first: first.state, states: waiting.states };
      await cards.gateway.cancel(locationId, attemptId, {
        key: systemIdGen.next(),
        actor,
        canCollect: true,
      });
      const done = await until(cards, locationId, attemptId, 'CANCELLED', 30_000);
      const attempt = await db
        .selectFrom('payment_attempts')
        .select(['state', 'provider_ref'])
        .where('id', '=', attemptId)
        .executeTakeFirst();
      let released = done.step.readerReleased === true;
      for (let i = 0; !released && i < 5; i += 1) {
        await sleep(1_500);
        released = (await cards.gateway.advance(locationId, attemptId)).readerReleased === true;
      }
      return {
        passed: done.step.state === 'CANCELLED' && attempt?.state === 'CANCELLED' && released,
        first: first.state,
        states: [...waiting.states, ...done.states],
        reference: attempt?.provider_ref,
        readerReleased: released,
        operations: await operations(attemptId),
      };
    });

    const manual = await scenario('C manual capture by the hub after authorization', async () => {
      const { attemptId, orderId, first } = await reserve(3456, 'MANUAL');
      const waiting = await until(cards, locationId, attemptId, 'WAITING', 20_000);
      if (waiting.step.state !== 'WAITING')
        return { passed: false, first: first.state, states: waiting.states };
      await presentSandboxTestCard(key, binding.readerId);
      const done = await until(cards, locationId, attemptId, 'CAPTURED', 45_000);
      const payments = await db
        .selectFrom('payments')
        .select(['amount_cents'])
        .where('order_id', '=', orderId)
        .execute();
      const ops = await operations(attemptId);
      let released = done.step.readerReleased === true;
      for (let i = 0; !released && i < 5; i += 1) {
        await sleep(1_500);
        released = (await cards.gateway.advance(locationId, attemptId)).readerReleased === true;
      }
      return {
        passed:
          done.step.state === 'CAPTURED' &&
          ops.includes('CAPTURE:1') &&
          payments.length === 1 &&
          payments[0]?.amount_cents === 3456 &&
          released,
        first: first.state,
        states: [...waiting.states, ...done.states],
        payments: payments.length,
        readerReleased: released,
        operations: ops,
      };
    });

    const passed = captured && cancelled && manual;
    evidence['finishedAt'] = new Date().toISOString();
    evidence['passed'] = passed;
    // Repository-root logs/ (ignored), whatever directory pnpm runs the script from.
    const logs = resolve(fileURLToPath(import.meta.url), '../../../../logs');
    mkdirSync(logs, { recursive: true });
    const file = join(logs, `card-sandbox-smoke-${Date.now()}.json`);
    writeFileSync(file, JSON.stringify(evidence, null, 2));
    process.stdout.write(`evidence: ${file}\n`);
    process.exitCode = passed ? 0 : 1;
  } finally {
    await db.destroy();
  }
}

void main();
